import {createPrivateKey,createPublicKey} from 'node:crypto';
import {validatedConfig} from '../supabase-local/connection.mjs';
import {validatedStorageConfig,storageLocation,LIVE_BUCKET} from '../supabase-local/storage.mjs';
import {validateExport,speechSsml,EXPORT_TIERS} from '../mp3-export.js';
import {RequestError} from '../safety.js';
export const ORIGIN='https://long-read-aloud.onrender.com';
export const GATEWAY='https://openapi.alipay.com/gateway.do';
export const LIVE_TIERS=EXPORT_TIERS;
export const MAX_AUDIO_BYTES=64*1024*1024;
export const POLICY_VERSION='2026-12-30-v1';
export const ID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const TOKEN=/^[a-f0-9]{64}$/;
export const problem=(status,message)=>new RequestError(status,message);
const pem=(kind,v)=>v.includes('-----BEGIN')?v:'-----BEGIN '+kind+'-----\n'+v.replace(/\s/g,'').match(/.{1,64}/g)?.join('\n')+'\n-----END '+kind+'-----';
function rsaPrivate(value){for(const kind of ['PRIVATE KEY','RSA PRIVATE KEY'])try{const k=createPrivateKey(pem(kind,value||''));if(k.asymmetricKeyType!=='rsa'||k.asymmetricKeyDetails.modulusLength<2048)continue;return k.export({type:'pkcs8',format:'pem'}).toString();}catch{}throw Error('正式应用 RSA2 私钥未配置或无效');}
function rsaPublic(value){try{const k=createPublicKey(pem('PUBLIC KEY',value||''));if(k.asymmetricKeyType!=='rsa'||k.asymmetricKeyDetails.modulusLength<2048)throw Error();return k.export({type:'spki',format:'pem'}).toString();}catch{throw Error('正式支付宝公钥未配置或无效');}}
export function normalizeAlipay(input){
  if(!/^20\d{14}$/.test(input?.appId||'')||!/^2088\d{12}$/.test(input?.sellerId||''))throw Error('正式 APP_ID 或商户 PID 无效（不得使用沙箱账号）');
  const privateKey=rsaPrivate(input.privateKey),alipayPublicKey=rsaPublic(input.alipayPublicKey);
  if(createPublicKey(privateKey).export({type:'spki',format:'pem'}).toString()===alipayPublicKey)throw Error('应用公钥不能充当支付宝公钥');
  return {appId:input.appId,sellerId:input.sellerId,privateKey,alipayPublicKey};
}
export function normalizeLiveConfig(raw){
  if(raw?.origin!==ORIGIN||!TOKEN.test(raw?.dataKey||'')||raw?.paidTierConfirmed!==true)throw Error('正式站点、独立加密密钥或 S0 确认未配置');
  const alipay=normalizeAlipay(raw.alipay),database=validatedConfig(raw.database),storage=validatedStorageConfig(raw.storage,{bucket:LIVE_BUCKET}),loc=storageLocation(database);
  if(!database.ca||loc.projectRef!==storage.projectRef||loc.region!==storage.region)throw Error('正式存储和数据库必须匹配且启用证书验证');
  if(!/^[a-z0-9]{2,32}$/.test(raw.azure?.region||'')||!/^[A-Za-z0-9_-]{16,256}$/.test(raw.azure?.key||''))throw Error('正式 S0 语音配置无效');
  return {origin:ORIGIN,dataKey:raw.dataKey,alipay,database,storage,azure:{region:raw.azure.region,key:raw.azure.key,enabled:true,mode:'live-s0'},paidTierConfirmed:true};
}
export function readLiveConfig(env){
  if(env.READER_LIVE_MODE!=='enabled')return null;
  // Production-only, explicit double opt-in; cannot activate from a sandbox terminal.
  if(env.NODE_ENV!=='production'||env.READER_LIVE_CONFIRM!=='yes'||!env.RENDER)throw Error('正式环境尚未明确授权');
  const config=normalizeLiveConfig(JSON.parse(env.READER_LIVE_CONFIG||'{}'));
  return {...config,acceptNew:env.READER_LIVE_ACCEPT_ORDERS==='yes'};
}
export function validateLiveInput(body){
  if(body?.policyVersion!==POLICY_VERSION||body.termsConfirmed!==true)throw problem(400,'请确认本次购买及服务、隐私、退款规则。');
  if(body.provider!=='alipay'||!ID.test(body.id||''))throw problem(400,'订单参数无效。');
  const input=validateExport(body);validateBilling(input);
  return input;
}
export function validateBilling(input){
  // Conservative bound including the entire XML envelope and XML escaping.
  // Reject unusually markup-heavy content before collecting payment.
  const billable=input.chunks.reduce((sum,chunk)=>sum+Array.from(speechSsml(chunk,input.voice,input.speed)).reduce((n,c)=>n+(/\p{Script=Han}/u.test(c)?2:1),0),0);
  if(billable>2*input.chars+240*input.chunks.length||billable>80_000)throw problem(400,'文章包含过多特殊符号，暂不支持付费合成。请整理文字后重试。');
  return billable;
}
