import {createHmac,timingSafeEqual} from 'node:crypto';
import path from 'node:path';
import {RequestError} from './safety.js';
import {createOrderSandbox,readOrderSandboxConfig} from './order-sandbox.js';

const PATH=/^[a-z0-9][a-z0-9-]{0,63}$/i;
const SKU=/^[a-z0-9][a-z0-9_-]{0,79}$/i;
const IDENT=/^[a-zA-Z0-9_-]{1,160}$/;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const secret=value=>typeof value==='string'&&value.length>=32&&!/\s/.test(value);
const money=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0&&Math.abs(value*100-Math.round(value*100))<1e-6 ? Math.round(value*100) : null;
function reject(message='FastSpring 测试收银台暂不可用。') { return new RequestError(502,message); }

// The live integration remains unimplemented and cannot be enabled on Render.
// Use an independently configured TEST checkout, separate DB, and signed TEST webhooks.
export function readFastSpringTestConfig(env,host) {
  const base=readOrderSandboxConfig({...env,MP3_ORDER_MODE:'local-sandbox'},host);
  const checkoutPath=env.FASTSPRING_CHECKOUT_PATH||'';
  const pieces=checkoutPath.split('/');
  const products={290:env.FASTSPRING_TEST_PRODUCT_3000||'',690:env.FASTSPRING_TEST_PRODUCT_10000||'',1490:env.FASTSPRING_TEST_PRODUCT_30000||''};
  const username=env.FASTSPRING_API_USERNAME||'',password=env.FASTSPRING_API_PASSWORD||'',webhookSecret=env.FASTSPRING_WEBHOOK_SECRET||'',siteId=env.FASTSPRING_SITE_ID||'';
  const enabled=base.enabled&&env.MP3_ORDER_MODE==='fastspring-test'&&env.FASTSPRING_TEST_CONFIRMED==='yes'&&
    pieces.length===2&&pieces.every(v=>PATH.test(v))&&IDENT.test(siteId)&&
    !!username&&!username.includes(':')&&!/[\r\n]/.test(username)&&!!password&&!/[\r\n]/.test(password)&&secret(webhookSecret)&&
    new Set(Object.values(products)).size===3&&Object.values(products).every(v=>SKU.test(v));
  return {...base,enabled,mode:'fastspring-test',directory:base.directory?path.join(base.directory,'fastspring-test'):'',checkoutPath,storeSlug:pieces[0],siteId,products,username:enabled?username:'',password:enabled?password:'',webhookSecret:enabled?webhookSecret:''};
}

async function readResponse(response) {
  const reader=response.body?.getReader(); if(!reader) throw reject();
  const pieces=[];let bytes=0;
  try {
    for(;;) {const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;
      if(bytes>512*1024){await reader.cancel();throw reject();} pieces.push(Buffer.from(value));}
    return JSON.parse(Buffer.concat(pieces).toString('utf8'));
  } finally{reader.releaseLock();}
}

// FastSpring Sessions v2: https://developer.fastspring.com/reference/createsession
// The catalog price must match our server quote exactly (including tax).
export async function createHostedTestSession(config, binding, {fetchImpl=fetch,now=Date.now}={}) {
  if(!config.enabled||config.mode!=='fastspring-test')throw new RequestError(503,'测试收银台未配置。');
  const tags={lra_order:binding.id,lra_checkout:binding.nonce};
  const url='https://api.fastspring.com/v2/checkouts/'+config.checkoutPath.split('/').map(encodeURIComponent).join('/')+'/sessions';
  try {
    const response=await fetchImpl(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Basic '+Buffer.from(config.username+':'+config.password).toString('base64'),'Content-Type':'application/json','Accept':'application/json'},
      body:JSON.stringify({locale:'zh',country:'CN',live:false,orderTags:tags,cart:{lineItems:[{productPath:binding.product,quantity:1}]}})});
    if(response.status!==201)throw reject();
    const data=await readResponse(response);
    const item=data.cart?.lineItems?.[0];
    const expiresAt=Date.parse(data.expires);
    if(data.live!==false||data.status!=='OPEN'||data.currency!=='CNY'||data.country!=='CN'||!IDENT.test(data.id||'')||
      !Array.isArray(data.checkoutStatus)||!data.checkoutStatus.includes('READY_FOR_CHECKOUT')||data.checkoutStatus.includes('CONCLUDED')||
      data.orderTags?.lra_order!==tags.lra_order||data.orderTags?.lra_checkout!==tags.lra_checkout||
      data.cart?.lineItems?.length!==1||item?.productPath!==binding.product||item.quantity!==1||item.productType!=='ONE_TIME'||item.subscription||
      money(data.cart.withTaxNetTotal)!==binding.amountCents||money(data.cart.discountTotal)!==0||
      (data.warnings?.length||0)>0||!Number.isFinite(expiresAt)||expiresAt<=now())throw reject('测试商品、价格、币种或结账配置不一致，请核对后台。');
    const checkout=new URL(data.checkoutUrls?.webcheckoutUrl);
    if(checkout.protocol!=='https:'||checkout.hostname!==config.storeSlug+'.onfastspring.com'||checkout.port||checkout.username||checkout.password||
      checkout.pathname!=='/checkout/session/'+data.id||checkout.search||checkout.hash)throw reject('收银台地址不符合预期。');
    return {id:data.id,url:checkout.href,expiresAt};
  } catch(error) { if(error instanceof RequestError)throw error;throw reject(); }
}

// Verify the RAW bytes, not parsed/re-serialized JSON. The signed batch may be
// retried by FastSpring; the durable order DB deduplicates event/transaction IDs.
export function verifyTestWebhook(raw,signature,config,lookup) {
  if(!config.enabled||config.mode!=='fastspring-test')throw new RequestError(503,'测试回调尚未开放。');
  const expected=createHmac('sha256',config.webhookSecret).update(raw).digest('base64');
  if(typeof signature!=='string'||!(/^[A-Za-z0-9+/]{43}=$/).test(signature)||signature.length!==expected.length||!timingSafeEqual(Buffer.from(signature),Buffer.from(expected)))throw new RequestError(401,'支付回调签名无效。');
  let payload;
  try {payload=JSON.parse(raw.toString('utf8'));}catch{throw new RequestError(400,'支付回调格式不正确。');}
  if(!Array.isArray(payload?.events)||payload.events.length<1||payload.events.length>100)throw new RequestError(400,'支付事件格式不正确。');
  const verified=[];
  for(const event of payload.events) {
    // Other events (pending/failed/returns etc.) must not release an MP3.
    if(event?.type!=='order.completed')continue;
    const d=event.data, item=d?.items?.[0], orderId=d?.tags?.lra_order;
    // Ignore unrelated store products; treat any event claiming one of our
    // orders as invalid unless it matches every frozen order attribute.
    if(orderId===undefined)continue;
    const binding=UUID.test(orderId||'')?lookup(orderId):null;
    if(event.live!==false||d?.live!==false||d.completed!==true||d.siteId!==config.siteId||d.currency!=='CNY'||d.payment?.type!=='test'||
      !IDENT.test(event.id||'')||!IDENT.test(d.order||'')||d.id!==d.order||!binding||binding.sessionState!=='ready'||
      d.tags.lra_checkout!==binding.nonce||d.items?.length!==1||item?.product!==binding.product||item.quantity!==1||
      item.subscription||item.parentSubscription||money(d.total)!==binding.amountCents||money(d.discount)!==0)
      throw new RequestError(409,'测试支付事件与站内订单不一致，需核对。');
    verified.push({provider:'fastspring',orderId,eventId:event.id,transactionId:d.order,status:'SUCCESS',amountCents:binding.amountCents,currency:'CNY'});
  }
  return verified;
}

export function createFastSpringTest(config,{fetchImpl=fetch,now=Date.now,generate,merge}={}) {
  const sandbox=createOrderSandbox(config,{now,...(generate?{generate}:{}),...(merge?{merge}:{})});
  if(!config.enabled)return sandbox;
  const {store,acceptVerifiedPayment}=sandbox;
  async function checkout(id,token) {
    const order=store.status(id,token), product=config.products[order.amountCents];
    if(!product)throw new RequestError(409,'测试产品尚未配置。');
    const reserved=store.beginCheckout(id,token,product);
    if(!reserved.created) {
      const current=store.status(id,token);
      if(current.checkoutUrl)return current;
      throw new RequestError(409,'收银台正在创建、已过期或创建失败。请先查询原订单，必要时新建测试订单。');
    }
    try {
      const result=await createHostedTestSession(config,store.paymentBinding(id),{fetchImpl,now});
      store.finishCheckout(id,result); 
      return store.status(id,token);
    } catch(error){store.failCheckout(id);throw error;}
  }
  function webhook(raw,signature) {
    const events=verifyTestWebhook(raw,signature,config,store.paymentBinding);
    for(const event of events)acceptVerifiedPayment(event);
    return {accepted:events.length};
  }
  return {...sandbox,checkout,webhook};
}
