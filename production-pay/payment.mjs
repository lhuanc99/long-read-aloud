import {createRequire} from 'node:module';
import {GATEWAY,ID,problem} from './validate.mjs';
const {AlipaySdk}=createRequire(new URL('../alipay-sandbox/package.json',import.meta.url))('alipay-sdk');
const success=new Set(['TRADE_SUCCESS','TRADE_FINISHED']);
const TRADE=/^[0-9]{10,64}$/;
export function makeLiveSDK(config){
  return new AlipaySdk({appId:config.appId,privateKey:config.privateKey,alipayPublicKey:config.alipayPublicKey,keyType:'PKCS8',gateway:GATEWAY,signType:'RSA2',camelcase:false,timeout:15000});
}
export function cents(value){if(typeof value!=='string'||!/^\d{1,9}(?:\.\d{1,2})?$/.test(value))return -1;const [a,b='']=value.split('.');return Number(a)*100+Number(b.padEnd(2,'0'));}
function expires(time){return new Date(time+8*3600000).toISOString().slice(0,19).replace('T',' ');}
export function checkGatewayUrl(raw){const url=new URL(raw);if(url.origin!==new URL(GATEWAY).origin||url.pathname!==new URL(GATEWAY).pathname||url.username||url.password||url.hash)throw Error('Incorrect Alipay gateway');return url.href;}
export function createLivePayment({sdk,config,orders,origin}){
  const store=orders.store,pending=new Map();
  async function checkout(id,token){
    const order=await orders.status(id,token);
    if(order.provider!=='alipay'||order.payment!=='pending'||order.quoteExpired)throw problem(409,'订单已付款或已过期。');
    const reserved=await store.beginCheckout(id,token,'mp3-live');
    if(!reserved.created&&reserved.session.state!=='ready')throw problem(409,'收银台暂不可用，请新建订单。');
    try{
      const url=checkGatewayUrl(sdk.pageExec('alipay.trade.page.pay','GET',{notifyUrl:origin+'/api/live-orders/notify',returnUrl:origin+'/purchase.html',bizContent:{out_trade_no:id,total_amount:(order.amountCents/100).toFixed(2),subject:'长文朗读器 MP3 单次下载',product_code:'FAST_INSTANT_TRADE_PAY',time_expire:expires(order.quoteExpiresAt)}}));
      if(reserved.created)await store.finishCheckout(id,{id,url:GATEWAY,expiresAt:order.quoteExpiresAt});
      return {checkoutUrl:url};
    }catch{if(reserved.created)await store.failCheckout(id).catch(()=>{});throw problem(502,'支付宝收银台暂不可用，请稍后再试。');}
  }
  function matching(data,id,binding,{callback=false}={}){
    if(!binding||binding.provider!=='alipay'||binding.product!=='mp3-live'||binding.sessionState!=='ready'||!ID.test(id||'')||data.out_trade_no!==id||cents(data.total_amount)!==binding.amountCents||!TRADE.test(data.trade_no||'')||!success.has(data.trade_status)||
      (data.app_id!==undefined&&data.app_id!==config.appId)||(data.seller_id!==undefined&&data.seller_id!==config.sellerId)||
      (callback&&(data.app_id!==config.appId||data.seller_id!==config.sellerId))||
      ['refund_fee','refund_amount','refund_total_amount'].some(k=>data[k]!==undefined&&cents(data[k])!==0)||!!data.gmt_refund)throw problem(409,'支付宝交易与原订单不一致。');
    return {provider:'alipay',orderId:id,eventId:'alipay-paid-'+data.trade_no,transactionId:data.trade_no,status:'SUCCESS',currency:'CNY',amountCents:binding.amountCents};
  }
  async function reconcile(id,expectedTrade){
    const binding=await store.paymentBinding(id);if(!binding||binding.product!=='mp3-live'||binding.sessionState!=='ready'||binding.payment==='paid')return;
    if(pending.has(id)){const result=await pending.get(id);if(expectedTrade&&result!==expectedTrade)throw problem(409,'支付流水不一致。');return result;}
    const work=(async()=>{try{
      const data=await sdk.exec('alipay.trade.query',{bizContent:{out_trade_no:id}},{validateSign:true});
      if(data.code!=='10000'){if(data.sub_code==='ACQ.TRADE_NOT_EXIST'){await store.recordAlipayCheck(id,'pending');return;}throw problem(502,'支付宝订单核对暂不可用。');}
      if(success.has(data.trade_status)){
        const event=matching(data,id,binding);if(expectedTrade&&event.transactionId!==expectedTrade)throw problem(409,'付款流水不一致。');await orders.acceptVerifiedPayment(event);return event.transactionId;
      }
      if(data.out_trade_no!==id||(data.app_id!==undefined&&data.app_id!==config.appId)||(data.seller_id!==undefined&&data.seller_id!==config.sellerId)||!['WAIT_BUYER_PAY','TRADE_CLOSED'].includes(data.trade_status))throw problem(409,'支付宝交易与原订单不一致。');
      await store.recordAlipayCheck(id,data.trade_status==='TRADE_CLOSED'?'closed':'pending');
    }catch{await store.recordAlipayCheck(id,'error').catch(()=>{});throw problem(502,'支付宝订单核对暂未完成，请稍后查看。');}})();
    pending.set(id,work);try{return await work;}finally{pending.delete(id);}
  }
  async function notify(data){
    if(data.sign_type!=='RSA2'||typeof data.sign!=='string'||!sdk.checkNotifySignV2(data))throw problem(400,'通知验签失败。');
    const id=data.out_trade_no,binding=await store.paymentBinding(id),event=matching(data,id,binding,{callback:true});
    // Do not fulfill a delayed/stale notification on its own. The independently
    // signed trade query confirms the current trade before releasing audio.
    if(binding.payment==='paid'){await orders.acceptVerifiedPayment(event);return 'success';}
    if(await reconcile(id,event.transactionId)!==event.transactionId)throw problem(409,'等待支付状态确认。');
    return 'success';
  }
  return {checkout,reconcile,notify};
}
