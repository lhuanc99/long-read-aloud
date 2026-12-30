import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac, createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { RequestError } from './safety.js';
import { validateExport } from './mp3-export.js';

export const PAYMENT_METHODS = Object.freeze([{ id:'wechat', label:'微信支付' }, { id:'alipay', label:'支付宝' }]);
const providers = new Set([...PAYMENT_METHODS.map(p=>p.id), 'fastspring', 'waffo']);
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ACCESS = /^[a-f0-9]{64}$/;
const hash = value => createHash('sha256').update(value).digest('hex');
const QUOTE_TTL = 30 * 60 * 1000;
const RETENTION = 24 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 3;

function encrypt(text, key, orderId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(orderId));
  const ciphertext = Buffer.concat([cipher.update(text,'utf8'), cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),ciphertext]).toString('base64');
}
function decrypt(payload, key, orderId) {
  const bytes = Buffer.from(payload,'base64');
  const decipher = createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
  decipher.setAAD(Buffer.from(orderId)); decipher.setAuthTag(bytes.subarray(12,28));
  return Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString('utf8');
}

// SQLite is a local durable repository. Use ONE process and a persistent volume
// in any future production deployment, or replace with managed Postgres/storage.
// Never enable real payments on Render's temporary free-tier filesystem.
export function createOrderStore(directory, key, { now=Date.now }={}) {
  if (!Buffer.isBuffer(key) || key.length!==32) throw new Error('32-byte order encryption key required');
  mkdirSync(directory,{recursive:true,mode:0o700});
  const dbPath=path.join(directory,'orders.sqlite');
  const db=new DatabaseSync(dbPath); chmodSync(dbPath,0o600);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, fingerprint TEXT NOT NULL,
      provider TEXT NOT NULL CHECK(provider IN ('wechat','alipay','fastspring','waffo')),
      amount_cents INTEGER NOT NULL CHECK(amount_cents>0), currency TEXT NOT NULL CHECK(currency='CNY'),
      chars INTEGER NOT NULL, voice TEXT NOT NULL, speed REAL NOT NULL, text_cipher TEXT,
      payment TEXT NOT NULL DEFAULT 'pending' CHECK(payment IN ('pending','paid')),
      transaction_id TEXT, fulfillment TEXT NOT NULL DEFAULT 'locked' CHECK(fulfillment IN ('locked','queued','generating','ready','failed','expired')),
      progress INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      file_bytes INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL, quote_expires INTEGER NOT NULL, paid_at INTEGER, ready_at INTEGER, expires_at INTEGER,
      UNIQUE(provider,transaction_id)
    );
    CREATE TABLE IF NOT EXISTS payment_events (
      provider TEXT NOT NULL, event_id TEXT NOT NULL, digest TEXT NOT NULL, order_id TEXT NOT NULL,
      PRIMARY KEY(provider,event_id), FOREIGN KEY(order_id) REFERENCES orders(id)
    );
    CREATE TABLE IF NOT EXISTS checkout_sessions (
      order_id TEXT PRIMARY KEY REFERENCES orders(id), product TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('creating','ready','failed')),
      session_id TEXT UNIQUE, checkout_url TEXT, expires_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS alipay_payment_checks (
      order_id TEXT PRIMARY KEY REFERENCES orders(id), next_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL, outcome TEXT NOT NULL CHECK(outcome IN ('pending','closed','error')),
      consecutive_errors INTEGER NOT NULL DEFAULT 0
    );`);
  const get = id => db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  function tx(action) {
    db.exec('BEGIN IMMEDIATE');
    try { const result=action(); db.exec('COMMIT'); return result; }
    catch(error) { db.exec('ROLLBACK'); throw error; }
  }
  function requireOrder(id, token) {
    if (!ID.test(id || '') || !ACCESS.test(token || '')) throw new RequestError(404,'订单不存在或访问凭证无效。');
    const row=get(id);
    if (!row || !timingSafeEqual(Buffer.from(row.token_hash,'hex'),Buffer.from(hash(token),'hex'))) throw new RequestError(404,'订单不存在或访问凭证无效。');
    return row;
  }
  function view(row) {
    const expired=(row.expires_at && row.expires_at<=now()) || row.fulfillment==='expired';
    return { id:row.id, provider:row.provider, amountCents:row.amount_cents, currency:row.currency, chars:row.chars, voice:row.voice, speed:row.speed,
      payment:row.payment, fulfillment:expired?'expired':row.fulfillment,
      quoteExpiresAt:row.quote_expires, quoteExpired:row.payment==='pending'&&row.quote_expires<=now(),
      downloadExpiresAt:row.expires_at, current:row.progress, total:row.total, bytes:row.file_bytes, error:row.error, attempts:row.attempts };
  }
  function create(body, token) {
    if (!ID.test(body.id || '') || !ACCESS.test(token || '')) throw new RequestError(400,'订单标识无效。');
    if (!providers.has(body.provider)) throw new RequestError(400,'请选择支持的付款方式。');
    const input=validateExport(body);
    if (!Number.isInteger(body.expectedAmountCents) || body.expectedAmountCents!==input.priceCents) throw new RequestError(409,'价格已改变，请重新确认试算金额。');
    const fingerprint=createHmac('sha256',key).update(JSON.stringify([input.text,input.voice,input.speed])).digest('hex');
    return tx(()=>{
      const existing=get(body.id);
      if (existing) {
        const row=requireOrder(body.id,token);
        if (row.fingerprint!==fingerprint || row.provider!==body.provider || row.amount_cents!==input.priceCents) throw new RequestError(409,'此订单已绑定另一篇文章或收款方式，请创建新订单。');
        return view(row);
      }
      const created=now();
      db.prepare(`INSERT INTO orders (id,token_hash,fingerprint,provider,amount_cents,currency,chars,voice,speed,text_cipher,total,created_at,quote_expires)
        VALUES (?,?,?,?,?,'CNY',?,?,?,?,?,?,?)`).run(body.id,hash(token),fingerprint,body.provider,input.priceCents,input.chars,input.voice,input.speed,encrypt(input.text,key,body.id),input.chunks.length,created,created+QUOTE_TTL);
      return view(get(body.id));
    });
  }
  const sessionFor = id => db.prepare('SELECT * FROM checkout_sessions WHERE order_id=?').get(id);
  function status(id,token) {
    const row=requireOrder(id,token), result=view(row);
    if(!['fastspring','waffo','alipay'].includes(row.provider) || (row.provider==='alipay' && !sessionFor(id))) return result;
    const session=sessionFor(id);
    const checkoutState=session?.state==='ready'&&session.expires_at<=now()?'expired':session?.state||'not-started';
    return {...result,checkoutState,checkoutUrl:checkoutState==='ready'&&row.payment==='pending' ? session.checkout_url : null};
  }
  // Reserve the checkout before contacting FastSpring. An ambiguous request is
  // never sent again automatically: a new order is required.
  function beginCheckout(id,token,product) {
    return tx(()=>{
      const row=requireOrder(id,token);
      if(!['fastspring','waffo','alipay'].includes(row.provider)||row.payment!=='pending') throw new RequestError(409,'此订单不能创建收银台。');
      const existing=sessionFor(id);
      if(existing) return {created:false,session:existing};
      if(row.quote_expires<=now()) throw new RequestError(409,'订单已过期，请创建新订单。');
      const nonce=randomBytes(32).toString('hex');
      db.prepare("INSERT INTO checkout_sessions (order_id,product,nonce,state) VALUES (?,?,?,'creating')").run(id,product,nonce);
      return {created:true,session:sessionFor(id)};
    });
  }
  function finishCheckout(id,result) {
    const changed=db.prepare("UPDATE checkout_sessions SET state='ready',session_id=?,checkout_url=?,expires_at=? WHERE order_id=? AND state='creating'").run(result.id,result.url,result.expiresAt,id);
    if(changed.changes!==1) throw new Error('Checkout session is not reserved');
  }
  function failCheckout(id) {
    db.prepare("UPDATE checkout_sessions SET state='failed' WHERE order_id=? AND state='creating'").run(id);
  }
  function paymentBinding(id) {
    const row=get(id), session=sessionFor(id);
    if(!row||!['fastspring','waffo','alipay'].includes(row.provider)||!session) return null;
    return {id:row.id,provider:row.provider,payment:row.payment,amountCents:row.amount_cents,currency:row.currency,product:session.product,nonce:session.nonce,sessionState:session.state};
  }

  // Internal-only reconciliation. Browser tokens are neither needed nor exposed.
  // Bound the automatic polling window; retain older orders for manual/audit checks.
  function dueAlipayChecks(limit=4) {
    const time=now();
    if(!Number.isSafeInteger(limit)||limit<1||limit>20) throw new Error('Invalid payment check batch size');
    return db.prepare(`SELECT o.id FROM orders o JOIN checkout_sessions s ON s.order_id=o.id
      LEFT JOIN alipay_payment_checks c ON c.order_id=o.id
      WHERE o.provider='alipay' AND o.payment='pending' AND s.state='ready'
      AND o.quote_expires>=? AND (c.order_id IS NULL OR (c.outcome!='closed' AND c.next_at<=?))
      ORDER BY COALESCE(c.next_at,o.created_at),o.id LIMIT ?`).all(time-RETENTION,time,limit).map(row=>row.id);
  }
  function recordAlipayCheck(id,outcome) {
    if(!['pending','closed','error'].includes(outcome)) throw new Error('Invalid payment check outcome');
    return tx(()=>{
      const row=get(id), session=sessionFor(id);
      if(!row||row.provider!=='alipay'||row.payment!=='pending'||session?.state!=='ready') return;
      const previous=db.prepare('SELECT consecutive_errors,outcome FROM alipay_payment_checks WHERE order_id=?').get(id);
      if(previous?.outcome==='closed') return;
      const time=now(), errors=outcome==='error'?Math.min(10,(previous?.consecutive_errors||0)+1):0;
      const normalDelay=time<row.quote_expires?30_000:5*60_000;
      const delay=outcome==='error'?Math.max(normalDelay,Math.min(15*60_000,30_000*2**errors)):normalDelay;
      db.prepare(`INSERT INTO alipay_payment_checks(order_id,next_at,last_at,outcome,consecutive_errors) VALUES (?,?,?,?,?)
        ON CONFLICT(order_id) DO UPDATE SET next_at=excluded.next_at,last_at=excluded.last_at,outcome=excluded.outcome,consecutive_errors=excluded.consecutive_errors`).run(id,time+delay,time,outcome,errors);
    });
  }

  // TRUSTed INTERNAL interface only: an official gateway adapter must validate
  // signature, merchant/app identity, transaction truth and decrypt its callback
  // before constructing this object. No route accepts a client "paid" flag.
  function recordVerifiedPayment(event) {
    if (!event || !providers.has(event.provider) || !ID.test(event.orderId||'') || typeof event.eventId!=='string' || !event.eventId || event.eventId.length>160 ||
      typeof event.transactionId!=='string' || !event.transactionId || event.transactionId.length>160 || event.status!=='SUCCESS' || event.currency!=='CNY' || !Number.isInteger(event.amountCents)) throw new RequestError(400,'支付确认数据无效。');
    const digest=hash(JSON.stringify([event.provider,event.eventId,event.orderId,event.transactionId,event.status,event.currency,event.amountCents]));
    return tx(()=>{
      const row=get(event.orderId);
      if (!row || row.provider!==event.provider || row.amount_cents!==event.amountCents || row.currency!==event.currency) throw new RequestError(409,'支付与订单不一致，需核对。');
      const previous=db.prepare('SELECT digest FROM payment_events WHERE provider=? AND event_id=?').get(event.provider,event.eventId);
      if (previous) { if (previous.digest!==digest) throw new RequestError(409,'支付事件重复但内容不一致。'); return view(row); }
      const used=db.prepare('SELECT id FROM orders WHERE provider=? AND transaction_id=?').get(event.provider,event.transactionId);
      if (used && used.id!==row.id) throw new RequestError(409,'支付流水已关联其他订单。');
      if (row.payment==='paid' && row.transaction_id!==event.transactionId) throw new RequestError(409,'订单出现不同的支付流水，请人工核对。');
      // A late genuine payment must not disappear: keep it paid for reconciliation/fulfillment.
      if (row.payment==='pending') db.prepare("UPDATE orders SET payment='paid',transaction_id=?,paid_at=?,fulfillment=?,error=? WHERE id=?").run(event.transactionId,now(),row.text_cipher?'queued':'failed',row.text_cipher?'':'付款较晚，原始文本已过期，需要人工核对处理。',row.id);
      db.prepare('INSERT INTO payment_events(provider,event_id,digest,order_id) VALUES (?,?,?,?)').run(event.provider,event.eventId,digest,row.id);
      return view(get(row.id));
    });
  }
  function confirmSandbox(id,token) {
    const row=requireOrder(id,token);
    if(['fastspring','waffo'].includes(row.provider) || sessionFor(id)) throw new RequestError(403,'真实平台测试订单不能模拟确认。');
    if (row.payment==='pending' && row.quote_expires<=now()) throw new RequestError(409,'试算订单已过期，请新建订单。');
    // Only called by the explicitly local simulation. This is not a real receipt.
    return recordVerifiedPayment({provider:row.provider,orderId:id,eventId:'sim-event-'+id,transactionId:'sim-transaction-'+id,status:'SUCCESS',currency:row.currency,amountCents:row.amount_cents});
  }
  function claim(id) {
    const claimed=tx(()=>{
      const row=get(id);
      if (!row || row.payment!=='paid' || row.fulfillment!=='queued' || row.attempts>=MAX_ATTEMPTS || !row.text_cipher) return null;
      db.prepare("UPDATE orders SET fulfillment='generating',attempts=attempts+1,progress=0,error='' WHERE id=?").run(id);
      return { id, cipher:row.text_cipher, voice:row.voice, speed:row.speed, total:row.total };
    });
    if (!claimed) return null;
    const {cipher,...job}=claimed;
    return {...job,text:decrypt(cipher,key,id)};
  }
  function retry(id,token) {
    return tx(()=>{
      const row=requireOrder(id,token);
      if (row.payment!=='paid' || row.fulfillment!=='failed' || row.attempts>=MAX_ATTEMPTS || !row.text_cipher) throw new RequestError(409,'当前订单不能重试。');
      db.prepare("UPDATE orders SET fulfillment='queued',error='' WHERE id=?").run(id);
      return view(get(id));
    });
  }
  function updateProgress(id,current) { db.prepare("UPDATE orders SET progress=? WHERE id=? AND payment='paid' AND fulfillment='generating' AND ?>=progress AND ?<=total").run(current,id,current,current); }
  function ready(id,bytes) {
    if (!Number.isSafeInteger(bytes)||bytes<=0) throw new Error('Invalid file size');
    return tx(()=>{
      const row=get(id); if (!row || row.payment!=='paid' || row.fulfillment!=='generating' || row.progress!==row.total) throw new Error('Cannot fulfill unverified or incomplete order');
      const time=now(); db.prepare("UPDATE orders SET fulfillment='ready',file_bytes=?,ready_at=?,expires_at=?,text_cipher=NULL,error='' WHERE id=?").run(bytes,time,time+RETENTION,id);
    });
  }
  function fail(id) { db.prepare("UPDATE orders SET fulfillment='failed',error='生成失败，可在原订单内重试。' WHERE id=? AND fulfillment='generating'").run(id); }
  function authorizeDownload(id,token) {
    const row=requireOrder(id,token);
    if (row.payment!=='paid' || row.fulfillment!=='ready') throw new RequestError(409,'付款确认并生成完成后才能下载。');
    if (row.expires_at<=now()) throw new RequestError(410,'下载期限已结束。');
    return { bytes:row.file_bytes };
  }
  function recoverInterrupted() {
    db.prepare("UPDATE orders SET fulfillment='queued',attempts=CASE WHEN attempts>0 THEN attempts-1 ELSE 0 END WHERE payment='paid' AND fulfillment='generating'").run();
  }
  function nextQueued() { return db.prepare("SELECT id FROM orders WHERE payment='paid' AND fulfillment='queued' AND text_cipher IS NOT NULL AND attempts<? ORDER BY paid_at,id LIMIT 1").get(MAX_ATTEMPTS)?.id; }
  function cleanupExpired() {
    return tx(()=>{
      const time=now();
      // Keep payment records for reconciliation; discard article content and eligible expired files.
      db.prepare("UPDATE orders SET text_cipher=NULL,fulfillment='expired' WHERE payment='pending' AND quote_expires<=? AND fulfillment='locked'").run(time-RETENTION);
      const expired=db.prepare("SELECT id FROM orders WHERE payment='paid' AND ((fulfillment='ready' AND expires_at<=?) OR (fulfillment='failed' AND paid_at<=?))").all(time,time-RETENTION);
      for (const {id} of expired) db.prepare("UPDATE orders SET text_cipher=NULL,fulfillment='expired' WHERE id=?").run(id);
      return expired.map(row=>row.id);
    });
  }
  function summary() {
    return db.prepare(`SELECT amount_cents AS amountCents, count(*) AS orders,
      sum(payment='paid') AS paid, sum(ready_at IS NOT NULL) AS completed
      FROM orders GROUP BY amount_cents ORDER BY amount_cents`).all();
  }
  return { summary,create,status,beginCheckout,finishCheckout,failCheckout,paymentBinding,dueAlipayChecks,recordAlipayCheck,recordVerifiedPayment,confirmSandbox,claim,retry,updateProgress,ready,fail,authorizeDownload,recoverInterrupted,nextQueued,cleanupExpired,close:()=>db.close() };
}
