import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {orderSchemaName,orderSchemaSQL,createPostgresOrderStore,LIVE_SCHEMA} from './order-store.mjs';
const schema='reader_orders_test_'+'a'.repeat(24);
const config={host:'aws-0-eu-west-1.pooler.supabase.com',user:'postgres.abcdefghijklmnopqrst',port:5432,database:'postgres',password:'local-test-no-secret'};
const key=randomBytes(32),token=randomBytes(32).toString('hex');
const input={id:randomUUID(),text:'测试订单的文章明文不能储存',voice:'zh-CN-XiaoxiaoNeural',speed:1,rightsConfirmed:true,provider:'alipay',expectedAmountCents:290};
function fake(){const sql=[];let failInsert=false,ended=false;return {sql,get ended(){return ended;},fail(){failInsert=true;},PoolImpl:class{constructor(options){assert.equal(options.ssl.rejectUnauthorized,true);}on(){}async connect(){return {release(){},async query(q,params=[]){sql.push([q,params]);if(q.startsWith(`INSERT INTO ${schema}.orders`)){if(failInsert)throw Error('synthetic failure');return {rows:[{id:params[0],provider:'alipay',amount_cents:params[3],currency:'CNY',payment:'pending',fulfillment:'locked',quote_expires:params[10],text_cipher:params[7],progress:0,total:params[8]}]};}return {rows:[]};}};}async end(){ended=true;}}};}
test('migration is isolated, enables RLS and disallows any arbitrary schema identifier',()=>{
  for(const bad of ['public','storage','reader_orders_test_x; DROP TABLE x','reader_alipay_production'])assert.throws(()=>orderSchemaName(bad));
  const sql=orderSchemaSQL(schema);assert.match(sql,new RegExp(`CREATE SCHEMA IF NOT EXISTS ${schema}`));assert.equal((sql.match(/ENABLE ROW LEVEL SECURITY/g)||[]).length,4);assert.match(sql,/transaction_id text UNIQUE/);assert.ok(!sql.includes('DROP '));
});
test('server validates price and access shape; only encrypted text and token hash reach SQL',async()=>{
  const f=fake(),store=await createPostgresOrderStore(config,key,{schema,PoolImpl:f.PoolImpl});
  await assert.rejects(store.create({...input,expectedAmountCents:1},token),e=>e.status===409);
  await assert.rejects(store.create({...input,provider:'wechat'},token),e=>e.status===400);
  await assert.rejects(store.status(input.id,'bad'),e=>e.status===404);
  const order=await store.create(input,token);assert.equal(order.payment,'pending');assert.ok(!Object.hasOwn(order,'text_cipher'));
  const [sql,params]=f.sql.find(([s])=>s.startsWith(`INSERT INTO ${schema}.orders`));assert.ok(sql.includes('$8'));assert.notEqual(params[1],token);assert.notEqual(params[7],input.text);assert.ok(!JSON.stringify(f.sql).includes(input.text));assert.ok(!JSON.stringify(f.sql).includes(token));
  await store.close();assert.ok(f.ended);
});
test('failed write rolls back, no success or automatic fallback',async()=>{
  const f=fake(),store=await createPostgresOrderStore(config,key,{schema,PoolImpl:f.PoolImpl});f.fail();await assert.rejects(store.create(input,token));assert.equal(f.sql.at(-1)[0],'ROLLBACK');await store.close();
});

test('live checkout has no daily or lifetime quota; hourly abuse and failed fulfillment protection remain',async()=>{
  const orders=new Map(),sessions=new Map();
  let unresolved=0,recent=0;
  const now=()=>1234567890000;
  const prefix=LIVE_SCHEMA+'.';
  class PoolImpl{
    on(){} async end(){}
    async connect(){return {release(){},async query(q,p=[]){
      if(q.startsWith('SELECT * FROM '+prefix+'orders'))return {rows:orders.has(p[0])?[orders.get(p[0])]:[]};
      if(q.includes("payment='paid' AND fulfillment IN ('failed','expired')"))return {rows:[{count:unresolved}]};
      if(q.includes('WHERE created_at>='))return {rows:[{count:recent}]};
      if(q.startsWith('INSERT INTO '+prefix+'orders')){const row={id:p[0],token_hash:p[1],amount_cents:p[3],provider:'alipay',currency:'CNY',payment:'pending',fulfillment:'locked',quote_expires:p[10],download_count:0};orders.set(row.id,row);recent++;return {rows:[row]};}
      if(q.startsWith('SELECT * FROM '+prefix+'checkout_sessions'))return {rows:sessions.has(p[0])?[sessions.get(p[0])]:[]};
      if(q.startsWith('INSERT INTO '+prefix+'checkout_sessions')){const row={order_id:p[0],product:p[1],nonce:p[2],state:'creating'};sessions.set(p[0],row);return {rows:[row]};}
      if(q==='BEGIN'||q==='COMMIT'||q==='ROLLBACK'||q.startsWith('SELECT pg_advisory_xact_lock')||q.startsWith('CREATE SCHEMA'))return {rows:[]};
      throw Error('Unexpected SQL: '+q);
    }};}
  }
  const store=await createPostgresOrderStore(config,key,{schema:LIVE_SCHEMA,now,PoolImpl});
  try{
    // Twelve reservations on the very same day exceed both former pilot caps.
    for(let i=0;i<12;i++){const id=randomUUID();await store.create({...input,id},token);assert.equal((await store.beginCheckout(id,token,'mp3-live')).created,true);}
    assert.equal(sessions.size,12);
    const pendingId=randomUUID();await store.create({...input,id:pendingId},token);
    unresolved=1;
    await assert.rejects(store.create({...input,id:randomUUID()},token),e=>e.status===503);
    await assert.rejects(store.beginCheckout(pendingId,token,'mp3-live'),e=>e.status===503);
    unresolved=0;recent=60;
    await assert.rejects(store.create({...input,id:randomUUID()},token),e=>e.status===429);
  }finally{await store.close();}
});
