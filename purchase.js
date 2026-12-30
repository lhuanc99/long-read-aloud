// Official live checkout. Credentials remain browser-local, never in a URL.
const $=id=>document.getElementById(id),KEY='reader-live-order-v1',DRAFT='reader-live-draft-v1';
const mobile=!!navigator.userAgentData?.mobile||/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)||navigator.maxTouchPoints>1&&/Macintosh/.test(navigator.userAgent);
let config=null,credential=null,order=null,busy=false,stored=true,feedback='',timer=null;
const idPattern=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,tokenPattern=/^[a-f0-9]{64}$/;
const parseCode=raw=>{const [id,token,...extra]=String(raw||'').trim().split('.');return !extra.length&&idPattern.test(id||'')&&tokenPattern.test(token||'')?{id,token}:null;};
const recovery=c=>c?c.id+'.'+c.token:'';
const fmt=c=>'¥'+(c/100).toFixed(2);
function remember(value){credential=value;stored=true;try{if(value)localStorage.setItem(KEY,recovery(value));else localStorage.removeItem(KEY);}catch{stored=false;}}
function restore(){try{credential=parseCode(localStorage.getItem(KEY));}catch{stored=false;}}
function initializeDraft(){try{const raw=sessionStorage.getItem(DRAFT);sessionStorage.removeItem(DRAFT);const d=JSON.parse(raw||'null');if(d&&typeof d.text==='string'&&d.text.length<=60000){$('article').value=d.text;if([...$('voice').options].some(o=>o.value===d.voice))$('voice').value=d.voice;const speed=Number(d.speed);if(speed>=.5&&speed<=2&&Math.abs(speed*10-Math.round(speed*10))<1e-6)$('speed').value=speed.toFixed(1);}}catch{}}
function input(){return {text:$('article').value.trim(),voice:$('voice').value,speed:Number($('speed').value),provider:'alipay',rightsConfirmed:$('rights').checked,termsConfirmed:$('terms').checked,policyVersion:config?.policyVersion};}
function count(){return Array.from(input().text).length;}
function tier(){const n=count();return config?.tiers?.find(t=>n>0&&n<=t.maxChars);}
function validSpeed(){const n=input().speed;return Number.isFinite(n)&&n>=.5&&n<=2&&Math.abs(n*10-Math.round(n*10))<1e-6;}
function show(id,v){$(id).hidden=!v;}
function draw(){
  const online=config?.enabled===true,accept=online&&config.acceptNew===true,editable=accept&&!credential&&!busy,paid=order?.payment==='paid'&&!order.refunded,ready=paid&&order.fulfillment==='ready',pending=order?.payment==='pending'&&!order.quoteExpired;
  for(const id of ['article','voice','speed','rights','terms'])$(id).disabled=!editable;
  $('create').disabled=!editable||!tier()||!input().rightsConfirmed||!input().termsConfirmed||!validSpeed()||mobile;
  show('create',!credential);show('recoverPanel',!credential);show('credentialPanel',!!credential);show('refresh',!!credential);show('newOrder',!!credential);show('storageNotice',!!credential&&!stored);
  $('recover').disabled=busy||!online||!parseCode($('recoverCode').value);$('copy').disabled=busy;$('reveal').disabled=busy;$('newOrder').disabled=busy;$('refresh').disabled=busy||!online;
  $('articleCount').textContent=count().toLocaleString()+' 字'+(count()>30000?' · 超过下载上限':'');$('orderChars').textContent=order?order.chars.toLocaleString():count()?count().toLocaleString():'—';$('amount').textContent=order?fmt(order.amountCents):tier()?fmt(tier().cents):'—';
  $('serviceStatus').textContent=!config?'正在连接订单服务…':accept?'单次购买已开放；在线朗读继续免费。':online?'新付款暂时关闭。已有订单仍可查询、恢复下载。':'正式收款暂未开放，请稍后再试。';
  show('mobileNotice',mobile);$('orderId').textContent=order?'订单号：'+order.id:'';$('code').value=recovery(credential);
  show('pay',!!pending&&!mobile&&order.checkoutState!=='failed');$('pay').disabled=busy||!accept||!pending||(!stored&&!$('saved').checked);
  $('pay').textContent=order?.checkoutState==='ready'?'继续前往支付宝付款':'前往支付宝付款';
  $('download').disabled=busy||!online||!ready||order.downloadsRemaining<=0;$('download').textContent=ready?'下载 MP3（剩余 '+order.downloadsRemaining+' 次）':'下载 MP3';
  show('progress',paid&&['queued','generating'].includes(order.fulfillment));$('progress').max=Math.max(1,order?.total||1);$('progress').value=order?.current||0;
  const detail=order?.refunded?'订单已退款。':order?.payment==='pending'?(order.quoteExpired?'订单付款时限已结束；若已付款，请勿重复支付，联系客服核对。':order.checkoutState==='ready'?'等待支付宝确认付款，系统将自动核对。':order.checkoutState==='failed'?'收银台未创建成功，请新建订单。':'订单已确认，请前往支付宝。'):order?({queued:'已确认付款，正在排队生成音频。',generating:`正在合成 ${order.current}/${order.total} 段，请保留取件码。`,ready:'支付成功，真实 MP3 已生成，可以下载。',failed:order.error||'生成未完成，请联系客服核实退款。',expired:'文件保存期限已结束。'})[order.fulfillment]:credential?'正在核对已有订单…':count()>30000?'超出 30,000 字，请拆分文章。':'请先确认订单。';
  $('orderStatus').textContent=feedback||detail||'正在查询订单…';
}
async function api(url,method='GET',body){const response=await fetch(url,{method,cache:'no-store',headers:{...(credential?{'X-Order-Token':credential.token}:{}),...(method==='POST'?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(100_000)});const data=await response.json();if(!response.ok){const e=Error(data.error||'请求未完成，请稍后再试。');e.status=response.status;throw e;}return data;}
const url=suffix=>'/api/live-orders/'+credential.id+(suffix||'');
function schedule(){clearTimeout(timer);timer=null;if(credential&&config?.enabled&&order&&!order.refunded&&((order.payment==='pending'&&!order.quoteExpired&&order.checkoutState==='ready')||['queued','generating'].includes(order.fulfillment)))timer=setTimeout(()=>refresh(),9000);}
async function task(fn){if(busy)return;busy=true;feedback='';draw();try{await fn();}catch(e){feedback=e.message||'请求未完成，请稍后再试。';}finally{busy=false;draw();schedule();}}
function refresh(){if(credential)return task(async()=>{order=await api(url());});}
for(const id of ['article','voice','speed','rights','terms','recoverCode','saved']){$(id).addEventListener('input',draw);$(id).addEventListener('change',draw);}
$('create').onclick=()=>task(async()=>{if(credential||!tier()||!config.acceptNew||mobile)return;const bytes=crypto.getRandomValues(new Uint8Array(32));remember({id:crypto.randomUUID(),token:Array.from(bytes,n=>n.toString(16).padStart(2,'0')).join('')});
  try{order=await api('/api/live-orders/create','POST',{...input(),id:credential.id,expectedAmountCents:tier().cents});}catch(e){if([400,403,409,413,415,429].includes(e.status))remember(null);throw e;}});
$('pay').onclick=()=>task(async()=>{if(!credential||mobile||(!stored&&!$('saved').checked))return;const r=await api(url('/checkout'),'POST',{});const u=new URL(r.checkoutUrl);if(u.origin!=='https://openapi.alipay.com'||u.pathname!=='/gateway.do'||u.username||u.password)throw Error('支付宝收银台地址异常。');location.assign(u.href);});
$('refresh').onclick=refresh;
$('recover').onclick=()=>task(async()=>{if(credential)return;const c=parseCode($('recoverCode').value);if(!c)throw Error('请输入完整的订单取件码。');credential=c;try{order=await api(url());remember(c);$('recoverCode').value='';}catch(e){credential=null;throw e;}});
$('copy').onclick=()=>task(async()=>{if(!credential)return;try{await navigator.clipboard.writeText(recovery(credential));$('saved').checked=true;feedback='取件码已复制，请妥善保存。';}catch{$('code').type='text';$('code').select();feedback='请手动复制并保存完整取件码。';}});
$('reveal').onclick=()=>{$('code').type=$('code').type==='password'?'text':'password';$('reveal').textContent=$('code').type==='text'?'隐藏':'显示';};
$('newOrder').onclick=()=>{if(!confirm('请先保存当前订单取件码。继续后将在本设备移除当前订单凭证。确定新建？'))return;clearTimeout(timer);remember(null);order=null;feedback='';$('saved').checked=false;$('code').type='password';$('reveal').textContent='显示';draw();};
$('download').onclick=()=>task(async()=>{if(!credential||order?.payment!=='paid'||order.fulfillment!=='ready')return;const response=await fetch(url('/file'),{cache:'no-store',headers:{'X-Order-Token':credential.token},signal:AbortSignal.timeout(180_000)});if(!response.ok||!/^audio\/mpeg/i.test(response.headers.get('content-type')||'')){let message='下载未完成，请刷新订单后重试。';try{message=(await response.json()).error||message;}catch{}throw Error(message);}const blob=await response.blob();if(!blob.size||(order.bytes&&blob.size!==order.bytes))throw Error('音频下载不完整，请稍后重试。');const temp=URL.createObjectURL(blob),a=document.createElement('a');a.href=temp;a.download='长文朗读.mp3';a.click();setTimeout(()=>URL.revokeObjectURL(temp),60_000);order=await api(url());feedback='MP3 已准备下载。';});
// Never trust or keep Alipay's synchronous return parameters.
if(location.search||location.hash)history.replaceState(null,'','/purchase.html');
initializeDraft();restore();draw();
void (async()=>{try{config=await api('/api/live-orders/config');draw();if(credential&&config.enabled)await refresh();}catch{config={enabled:false,acceptNew:false};draw();}})();
window.addEventListener('pageshow',event=>{if(event.persisted&&credential&&config?.enabled)void refresh();});
