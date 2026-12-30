import {Pool} from 'pg';
import {createHash,createHmac,createCipheriv,createDecipheriv,randomBytes,timingSafeEqual} from 'node:crypto';
import {RequestError} from '../safety.js';
import {validateExport} from '../mp3-export.js';
import {databaseOptions} from './connection.mjs';
import {validateManifest,LIVE_BUCKET} from './storage.mjs';
import {SPEECH_SCHEMA,SPEECH_MAX_REQUESTS,validateSpeechTest} from './speech-sandbox.mjs';

// Only an isolated sandbox repository. No production gateway or public routes.
// Timestamps use double precision for exact integer millisecond values (well
// below 2^53), avoiding pg's bigint-to-string conversion; money is integer cents.
const ID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const TOKEN=/^[a-f0-9]{64}$/;
const QUOTE=30*60_000, RETENTION=24*3600_000, MAX_ATTEMPTS=3;
export const LIVE_SCHEMA='reader_alipay_live';
export const LIVE_MAX_ORDERS=10,LIVE_DAILY_ORDERS=3,LIVE_DOWNLOADS=5;
const hash=s=>createHash('sha256').update(s).digest('hex');
const problem=(status,message)=>new RequestError(status,message);
export function orderSchemaName(schema){
  if(schema!=='reader_alipay_sandbox'&&schema!==SPEECH_SCHEMA&&schema!==LIVE_SCHEMA&&!/^reader_orders_test_[a-f0-9]{24}$/.test(schema||''))throw Error('Invalid sandbox schema');return schema;
}
export function orderSchemaSQL(schema){
  const s=orderSchemaName(schema);
  return `CREATE SCHEMA IF NOT EXISTS ${s};
REVOKE ALL ON SCHEMA ${s} FROM PUBLIC;
CREATE TABLE IF NOT EXISTS ${s}.orders (
 id uuid PRIMARY KEY, token_hash text NOT NULL CHECK(length(token_hash)=64), fingerprint text NOT NULL,
 provider text NOT NULL CHECK(provider='alipay'), amount_cents integer NOT NULL CHECK(amount_cents>0), currency text NOT NULL CHECK(currency='CNY'),
 chars integer NOT NULL CHECK(chars>0), voice text NOT NULL, speed double precision NOT NULL, text_cipher text,
 payment text NOT NULL DEFAULT 'pending' CHECK(payment IN ('pending','paid')), transaction_id text UNIQUE,
 fulfillment text NOT NULL DEFAULT 'locked' CHECK(fulfillment IN ('locked','queued','generating','ready','failed','expired')),
 progress integer NOT NULL DEFAULT 0, total integer NOT NULL CHECK(total>0), attempts integer NOT NULL DEFAULT 0,
 file_bytes integer NOT NULL DEFAULT 0, error text NOT NULL DEFAULT '',
 created_at double precision NOT NULL, quote_expires double precision NOT NULL, paid_at double precision, ready_at double precision, expires_at double precision,
 CHECK(progress>=0 AND progress<=total), CHECK(attempts BETWEEN 0 AND 3), CHECK(file_bytes>=0),
 CHECK((payment='pending' AND transaction_id IS NULL AND paid_at IS NULL) OR (payment='paid' AND transaction_id IS NOT NULL AND paid_at IS NOT NULL)),
 CHECK(fulfillment<>'ready' OR (payment='paid' AND file_bytes>0 AND progress=total AND expires_at IS NOT NULL AND text_cipher IS NULL))
);
ALTER TABLE ${s}.orders ADD COLUMN IF NOT EXISTS audio_manifest jsonb;
${s===LIVE_SCHEMA?`ALTER TABLE ${s}.orders ADD COLUMN IF NOT EXISTS download_count integer NOT NULL DEFAULT 0 CHECK(download_count>=0);
ALTER TABLE ${s}.orders ADD COLUMN IF NOT EXISTS refunded boolean NOT NULL DEFAULT false;`:''}
CREATE TABLE IF NOT EXISTS ${s}.payment_events (event_id text PRIMARY KEY,digest text NOT NULL,order_id uuid NOT NULL REFERENCES ${s}.orders(id));
CREATE TABLE IF NOT EXISTS ${s}.checkout_sessions (order_id uuid PRIMARY KEY REFERENCES ${s}.orders(id),product text NOT NULL,nonce text NOT NULL UNIQUE,state text NOT NULL CHECK(state IN ('creating','ready','failed')),session_id text UNIQUE,checkout_url text,expires_at double precision);
${s===LIVE_SCHEMA?`ALTER TABLE ${s}.checkout_sessions ADD COLUMN IF NOT EXISTS reserved_at double precision NOT NULL DEFAULT 0;`:''}
CREATE TABLE IF NOT EXISTS ${s}.alipay_payment_checks (order_id uuid PRIMARY KEY REFERENCES ${s}.orders(id),next_at double precision NOT NULL,last_at double precision NOT NULL,outcome text NOT NULL CHECK(outcome IN ('pending','closed','error')),consecutive_errors integer NOT NULL DEFAULT 0);
ALTER TABLE ${s}.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.payment_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${s}.alipay_payment_checks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA ${s} FROM PUBLIC;
CREATE INDEX IF NOT EXISTS orders_queue_idx ON ${s}.orders(fulfillment,paid_at,id) WHERE payment='paid';`;
}
function seal(text,key,id){const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(Buffer.from(id));const data=Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');}
function open(text,key,id){const data=Buffer.from(text,'base64'),cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));cipher.setAAD(Buffer.from(id));cipher.setAuthTag(data.subarray(12,28));return Buffer.concat([cipher.update(data.subarray(28)),cipher.final()]).toString('utf8');}

export async function createPostgresOrderStore(config,key,{schema='reader_alipay_sandbox',now=Date.now,PoolImpl=Pool}={}){
  const s=orderSchemaName(schema),speech=s===SPEECH_SCHEMA,live=s===LIVE_SCHEMA,limit=speech||live?1:MAX_ATTEMPTS;
  const validateAudio=m=>validateManifest(m,live?{bucket:LIVE_BUCKET}:{});if(!Buffer.isBuffer(key)||key.length!==32)throw Error('32-byte encryption key required');
  const pool=new PoolImpl({...databaseOptions(config),max:4,idleTimeoutMillis:30_000,application_name:'long-read-alipay-sandbox'});
  // A crashed idle connection must not terminate the process or print secrets.
  pool.on?.('error',()=>console.error('Sandbox database connection interrupted'));
  const table=name=>`${s}.${name}`;
  const o=table('orders'),e=table('payment_events'),c=table('checkout_sessions'),p=table('alipay_payment_checks');
  // Serialize transactions per isolated schema, including simultaneous callback
  // and query races. This is intentionally simple for a low-volume sandbox.
  async function tx(fn){const client=await pool.connect();let broken=false;try{await client.query('BEGIN');await client.query('SELECT pg_advisory_xact_lock(hashtext($1))',[s]);const result=await fn(client);await client.query('COMMIT');return result;}catch(error){try{await client.query('ROLLBACK');}catch{broken=true;}throw error;}finally{client.release(broken);}}
  const one=async(client,sql,args=[]) => (await client.query(sql,args)).rows[0];
  const speechUsed=async client=>(await one(client,`SELECT COALESCE(SUM(attempts),0)::integer AS used FROM ${o}`))?.used;
  const get=(client,id)=>one(client,`SELECT * FROM ${o} WHERE id=$1`,[id]);
  async function assertLiveCapacity(client){
    if(!live)return;
    const unresolved=await one(client,`SELECT COUNT(*)::integer AS count FROM ${o} WHERE payment='paid' AND fulfillment IN ('failed','expired') AND ready_at IS NULL AND refunded=false`);if(unresolved?.count!==0)throw problem(503,'有待处理的付费订单，暂不接收新付款。');
    const reserved=await one(client,`SELECT COUNT(*)::integer AS total,COUNT(*) FILTER(WHERE reserved_at>=$1)::integer AS recent FROM ${c}`,[now()-RETENTION]);
    if(!Number.isInteger(reserved?.total)||!Number.isInteger(reserved?.recent)||reserved.total>=LIVE_MAX_ORDERS||reserved.recent>=LIVE_DAILY_ORDERS)throw problem(429,'试运营名额暂满，暂不接收新付款。');
  }
  const sessionFor=(client,id)=>one(client,`SELECT * FROM ${c} WHERE order_id=$1`,[id]);
  async function requireOrder(client,id,token){
    if(!ID.test(id||'')||!TOKEN.test(token||''))throw problem(404,'订单不存在或访问凭证无效。');
    const row=await get(client,id);if(!row||!timingSafeEqual(Buffer.from(row.token_hash,'hex'),Buffer.from(hash(token),'hex')))throw problem(404,'订单不存在或访问凭证无效。');return row;
  }
  function view(r){return {id:r.id,provider:r.provider,amountCents:r.amount_cents,currency:r.currency,chars:r.chars,voice:r.voice,speed:r.speed,payment:r.payment,...(live?{refunded:r.refunded===true,downloadsRemaining:Math.max(0,LIVE_DOWNLOADS-(r.download_count||0))}:{}),fulfillment:r.expires_at&&r.expires_at<=now()?'expired':r.fulfillment,quoteExpiresAt:r.quote_expires,quoteExpired:r.payment==='pending'&&r.quote_expires<=now(),downloadExpiresAt:r.expires_at,current:r.progress,total:r.total,bytes:r.file_bytes,error:r.error,attempts:r.attempts};}
  async function create(body,token){
    if(!ID.test(body.id||'')||!TOKEN.test(token||''))throw problem(400,'订单标识无效。');if(body.provider!=='alipay')throw problem(400,'请选择支付宝沙箱。');
    const input=speech?validateSpeechTest(body):validateExport(body);if(!Number.isInteger(body.expectedAmountCents)||body.expectedAmountCents!==input.priceCents)throw problem(409,'价格已改变，请重新确认。');
    const fingerprint=createHmac('sha256',key).update(JSON.stringify([input.text,input.voice,input.speed])).digest('hex');
    return tx(async client=>{if(await get(client,body.id)){const row=await requireOrder(client,body.id,token);if(row.fingerprint!==fingerprint||row.amount_cents!==input.priceCents)throw problem(409,'订单已绑定其他文章，请新建订单。');return view(row);}
      if(speech){const used=await speechUsed(client);if(!Number.isInteger(used)||used>=SPEECH_MAX_REQUESTS)throw problem(409,'真实语音测试额度已用完。');}
      if(live){await assertLiveCapacity(client);const recent=await one(client,`SELECT COUNT(*)::integer AS count FROM ${o} WHERE created_at>=$1`,[now()-3600_000]);if(!Number.isInteger(recent?.count)||recent.count>=60)throw problem(429,'订单请求过多，稍后再试。');}
      const time=now();return view(await one(client,`INSERT INTO ${o}(id,token_hash,fingerprint,provider,amount_cents,currency,chars,voice,speed,text_cipher,total,created_at,quote_expires) VALUES($1,$2,$3,'alipay',$4,'CNY',$5,$6,$7,$8,$9,$10,$11) RETURNING *`,[body.id,hash(token),fingerprint,input.priceCents,input.chars,input.voice,input.speed,seal(input.text,key,body.id),input.chunks.length,time,time+QUOTE]));});
  }
  async function status(id,token){return tx(async client=>{const row=await requireOrder(client,id,token),session=await sessionFor(client,id);const v=view(row);if(!session)return v;const state=session.state==='ready'&&session.expires_at<=now()?'expired':session.state;return {...v,checkoutState:state,checkoutUrl:state==='ready'&&row.payment==='pending'?session.checkout_url:null};});}
  async function beginCheckout(id,token,product){return tx(async client=>{const row=await requireOrder(client,id,token);if(row.payment!=='pending'||row.quote_expires<=now())throw problem(409,'订单不能创建收银台。');const session=await sessionFor(client,id);if(session)return {created:false,session};if(speech){const used=await speechUsed(client);if(!Number.isInteger(used)||used>=SPEECH_MAX_REQUESTS)throw problem(409,'真实语音测试额度已用完。');}await assertLiveCapacity(client);return {created:true,session:await one(client,live?`INSERT INTO ${c}(order_id,product,nonce,state,reserved_at) VALUES($1,$2,$3,'creating',$4) RETURNING *`:`INSERT INTO ${c}(order_id,product,nonce,state) VALUES($1,$2,$3,'creating') RETURNING *`,[id,product,randomBytes(32).toString('hex'),...(live?[now()]:[])])};});}
  async function finishCheckout(id,result){return tx(async client=>{const r=await client.query(`UPDATE ${c} SET state='ready',session_id=$2,checkout_url=$3,expires_at=$4 WHERE order_id=$1 AND state='creating'`,[id,result.id,result.url,result.expiresAt]);if(r.rowCount!==1)throw Error('Checkout not reserved');});}
  async function failCheckout(id){return tx(client=>client.query(`UPDATE ${c} SET state='failed' WHERE order_id=$1 AND state='creating'`,[id]));}
  async function paymentBinding(id){if(!ID.test(id||''))return null;return tx(async client=>{const row=await get(client,id),session=await sessionFor(client,id);if(!row||!session)return null;return {id,provider:row.provider,payment:row.payment,amountCents:row.amount_cents,currency:row.currency,product:session.product,nonce:session.nonce,sessionState:session.state,...(live?{transactionId:row.transaction_id,refunded:row.refunded}: {})};});}
  async function dueAlipayChecks(limit=4){if(!Number.isSafeInteger(limit)||limit<1||limit>20)throw Error('Invalid batch size');const time=now();return tx(async client=>(await client.query(`SELECT o.id FROM ${o} o JOIN ${c} s ON s.order_id=o.id LEFT JOIN ${p} c ON c.order_id=o.id WHERE o.payment='pending' AND s.state='ready' AND o.quote_expires>=$1 AND (c.order_id IS NULL OR(c.outcome!='closed' AND c.next_at<=$2)) ORDER BY COALESCE(c.next_at,o.created_at),o.id LIMIT $3`,[time-RETENTION,time,limit])).rows.map(r=>r.id));}
  async function recordAlipayCheck(id,outcome){if(!['pending','closed','error'].includes(outcome))throw Error('Invalid check outcome');return tx(async client=>{const row=await get(client,id),session=await sessionFor(client,id);if(!row||row.payment!=='pending'||session?.state!=='ready')return;const previous=await one(client,`SELECT consecutive_errors,outcome FROM ${p} WHERE order_id=$1`,[id]);if(previous?.outcome==='closed')return;const time=now(),errors=outcome==='error'?Math.min(10,(previous?.consecutive_errors||0)+1):0,normal=time<row.quote_expires?30_000:5*60_000,delay=outcome==='error'?Math.max(normal,Math.min(15*60_000,30_000*2**errors)):normal;await client.query(`INSERT INTO ${p}(order_id,next_at,last_at,outcome,consecutive_errors) VALUES($1,$2,$3,$4,$5) ON CONFLICT(order_id) DO UPDATE SET next_at=excluded.next_at,last_at=excluded.last_at,outcome=excluded.outcome,consecutive_errors=excluded.consecutive_errors`,[id,time+delay,time,outcome,errors]);});}
  async function recordVerifiedPayment(event){
    if(!event||event.provider!=='alipay'||!ID.test(event.orderId||'')||typeof event.eventId!=='string'||!event.eventId||event.eventId.length>160||typeof event.transactionId!=='string'||!event.transactionId||event.transactionId.length>160||event.status!=='SUCCESS'||event.currency!=='CNY'||!Number.isInteger(event.amountCents))throw problem(400,'支付确认数据无效。');
    const digest=hash(JSON.stringify([event.provider,event.eventId,event.orderId,event.transactionId,event.status,event.currency,event.amountCents]));
    return tx(async client=>{const row=await get(client,event.orderId),session=await sessionFor(client,event.orderId);if(!row||session?.state!=='ready'||row.amount_cents!==event.amountCents||row.currency!==event.currency)throw problem(409,'支付与订单不一致。');
      const old=await one(client,`SELECT digest FROM ${e} WHERE event_id=$1`,[event.eventId]);if(old){if(old.digest!==digest)throw problem(409,'支付事件内容不一致。');return view(row);}
      const used=await one(client,`SELECT id FROM ${o} WHERE transaction_id=$1`,[event.transactionId]);if(used&&used.id!==row.id)throw problem(409,'支付流水已关联其他订单。');if(row.payment==='paid'&&row.transaction_id!==event.transactionId)throw problem(409,'支付流水不一致。');
      if(row.payment==='pending')await client.query(`UPDATE ${o} SET payment='paid',transaction_id=$2,paid_at=$3,fulfillment=$4,error=$5 WHERE id=$1`,[row.id,event.transactionId,now(),row.text_cipher?'queued':'failed',row.text_cipher?'':'付款较晚，原始文本已过期，需要人工核对处理。']);
      await client.query(`INSERT INTO ${e}(event_id,digest,order_id) VALUES($1,$2,$3)`,[event.eventId,digest,row.id]);return view(await get(client,row.id));});
  }
  // Single worker only; production multi-worker leases are deliberately not implemented.
  async function claim(id){return tx(async client=>{const row=await get(client,id);if(!row||row.payment!=='paid'||row.fulfillment!=='queued'||row.attempts>=limit||!row.text_cipher||row.audio_manifest||(live&&row.refunded))return null;const text=open(row.text_cipher,key,id);
      if(speech){
        validateSpeechTest({text,voice:row.voice,speed:row.speed,rightsConfirmed:true});
        // Reserve the one-use paid attempt in the same committed transaction as claim.
        // Retained rows make the lifetime budget survive process and server restarts.
        const used=await speechUsed(client);
        if(!Number.isInteger(used)||used>=SPEECH_MAX_REQUESTS){await client.query(`UPDATE ${o} SET fulfillment='failed',error='真实语音测试额度已用完。' WHERE id=$1`,[id]);return null;}
      }
      await client.query(`UPDATE ${o} SET fulfillment='generating',attempts=attempts+1,progress=0,error='' WHERE id=$1`,[id]);return {id,voice:row.voice,speed:row.speed,total:row.total,text};});}
  async function retry(id,token){if(speech||live)throw problem(409,live?'请联系客服处理生成失败或退款，不会重复收费。':'真实语音测试不允许自动或手动重复合成。');return tx(async client=>{const r=await requireOrder(client,id,token);if(r.payment!=='paid'||r.fulfillment!=='failed'||r.attempts>=MAX_ATTEMPTS||!r.text_cipher)throw problem(409,'当前订单不能重试。');return view(await one(client,`UPDATE ${o} SET fulfillment='queued',error='' WHERE id=$1 RETURNING *`,[id]));});}
  async function updateProgress(id,current){return tx(client=>client.query(`UPDATE ${o} SET progress=$2 WHERE id=$1 AND payment='paid' AND fulfillment='generating' AND $2>=progress AND $2<=total`,[id,current]));}
  async function stageAudio(id,manifest){
    const m=validateAudio(manifest);if(m.id!==id)throw Error('Audio order mismatch');
    return tx(async client=>{const row=await get(client,id);if(!row||row.payment!=='paid'||row.fulfillment!=='generating'||row.progress!==row.total||row.audio_manifest)throw Error('Cannot stage audio');
      await client.query(`UPDATE ${o} SET audio_manifest=$2::jsonb WHERE id=$1`,[id,JSON.stringify(m)]);});
  }
  async function ready(id,bytes,manifest){
    if(!Number.isSafeInteger(bytes)||bytes<=0||bytes>128*1024*1024)throw Error('Invalid file size');
    if(manifest&&(validateAudio(manifest).id!==id||manifest.bytes!==bytes))throw Error('Audio manifest mismatch');
    if((s==='reader_alipay_sandbox'||speech||live)&&!manifest)throw Error('Durable audio required');
    return tx(async client=>{const row=await get(client,id);if(!row||row.payment!=='paid'||row.fulfillment!=='generating'||row.progress!==row.total)throw Error('Incomplete order');
      if(manifest){const match=await one(client,`SELECT id FROM ${o} WHERE id=$1 AND audio_manifest=$2::jsonb`,[id,JSON.stringify(manifest)]);if(!match)throw Error('Audio was not durably staged');}
      else if(row.audio_manifest)throw Error('Audio manifest is required');
      const time=now();await client.query(`UPDATE ${o} SET fulfillment='ready',file_bytes=$2,ready_at=$3,expires_at=$4,text_cipher=NULL,error='' WHERE id=$1`,[id,bytes,time,time+RETENTION]);});
  }
  async function pendingAudioCleanup(limit=8){if(!Number.isSafeInteger(limit)||limit<1||limit>20)throw Error('Invalid cleanup batch size');return tx(async client=>(await client.query(`SELECT id,audio_manifest AS manifest FROM ${o} WHERE fulfillment IN ('queued','failed','expired') AND audio_manifest IS NOT NULL ORDER BY created_at,id LIMIT $1`,[limit])).rows);}
  async function clearCleanedAudio(id,manifest){const m=validateAudio(manifest);if(m.id!==id)throw Error('Audio order mismatch');return tx(async client=>{const result=await client.query(`UPDATE ${o} SET audio_manifest=NULL WHERE id=$1 AND fulfillment IN ('queued','failed','expired') AND audio_manifest=$2::jsonb`,[id,JSON.stringify(m)]);if(result.rowCount!==1)throw Error('Cleanup state changed');});}
  async function fail(id){return tx(client=>client.query(`UPDATE ${o} SET fulfillment='failed',error=$2 WHERE id=$1 AND fulfillment='generating'`,[id,live?'音频生成未完成，请联系客服处理退款；不会自动重复合成或收费。':speech?'真实语音测试生成失败，不会重复调用 Azure。':'生成失败，可在原订单内重试。']));}
  async function authorizeDownload(id,token){return tx(async client=>{const r=await requireOrder(client,id,token);if(r.payment!=='paid'||r.fulfillment!=='ready'||(live&&r.refunded))throw problem(409,'付款确认并生成完成后才能下载。');if(r.expires_at<=now())throw problem(410,'下载期限已结束。');if((s==='reader_alipay_sandbox'||speech||live)&&!r.audio_manifest)throw problem(503,'音频存储尚未确认。');if(live){if(r.download_count>=LIVE_DOWNLOADS)throw problem(429,'下载次数已用完，请联系客服。');await client.query(`UPDATE ${o} SET download_count=download_count+1 WHERE id=$1`,[id]);}return {bytes:r.file_bytes,...(r.audio_manifest?{manifest:validateAudio(r.audio_manifest)}:{})};});}
  async function recoverInterrupted(){return tx(client=>client.query(live?`UPDATE ${o} SET fulfillment='failed',error='生成中断，请联系客服处理退款；不会自动再次合成。' WHERE payment='paid' AND fulfillment='generating'`:speech?`UPDATE ${o} SET fulfillment='failed',error='测试生成中断，保留计费额度且不重复调用 Azure。' WHERE payment='paid' AND fulfillment='generating'`:`UPDATE ${o} SET fulfillment='queued',attempts=GREATEST(0,attempts-1) WHERE payment='paid' AND fulfillment='generating'`));}
  async function nextQueued(){return tx(async client=>(await one(client,`SELECT id FROM ${o} WHERE payment='paid' AND fulfillment='queued' AND text_cipher IS NOT NULL AND audio_manifest IS NULL AND attempts<$1 ORDER BY paid_at,id LIMIT 1`,[limit]))?.id);}
  async function cleanupExpired(){return tx(async client=>{const time=now();await client.query(`UPDATE ${o} SET text_cipher=NULL,fulfillment='expired' WHERE payment='pending' AND quote_expires<=$1 AND fulfillment='locked'`,[time-RETENTION]);const result=await client.query(`UPDATE ${o} SET text_cipher=NULL,fulfillment='expired' WHERE payment='paid' AND ((fulfillment='ready' AND expires_at<=$1) OR (fulfillment='failed' AND paid_at<=$2)) RETURNING id`,[time,time-RETENTION]);return result.rows.map(r=>r.id);});}
  async function markRefunded(id){
    if(!live||!ID.test(id||''))throw Error('Invalid live order');
    return tx(async client=>{const row=await get(client,id);if(!row||row.payment!=='paid')return false;await client.query(`UPDATE ${o} SET refunded=true,fulfillment='expired',text_cipher=NULL,error='订单已退款。' WHERE id=$1`,[id]);return true;});
  }
  async function listLiveOrders(){if(!live)throw Error('Not a live order repository');return tx(async client=>(await client.query(`SELECT id,amount_cents,payment,fulfillment,refunded,created_at,paid_at,expires_at,download_count FROM ${o} ORDER BY created_at DESC LIMIT 100`)).rows);}
  async function recoverCheckout(){if(live)await tx(client=>client.query(`UPDATE ${c} SET state='failed' WHERE state='creating'`));}
  try{await tx(client=>client.query(orderSchemaSQL(s)));}catch(error){await pool.end().catch(()=>{});throw error;}
  return {create,status,beginCheckout,finishCheckout,failCheckout,paymentBinding,dueAlipayChecks,recordAlipayCheck,recordVerifiedPayment,claim,retry,updateProgress,stageAudio,ready,pendingAudioCleanup,clearCleanedAudio,fail,authorizeDownload,recoverInterrupted,nextQueued,cleanupExpired,...(live?{markRefunded,recoverCheckout,listLiveOrders}:{}),close:()=>pool.end()};
}
