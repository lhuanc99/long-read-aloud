import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createDatabaseClient} from '../supabase-local/connection.mjs';
import {createPostgresOrderStore,LIVE_SCHEMA,LIVE_MAX_ORDERS,LIVE_DAILY_ORDERS,LIVE_DOWNLOADS} from '../supabase-local/order-store.mjs';
import {createStorage,verifyPrivateBucket,LIVE_BUCKET} from '../supabase-local/storage.mjs';
import {validateExport,mergeMp3,synthesizeAzure} from '../mp3-export.js';
import {LIVE_TIERS,MAX_AUDIO_BYTES,POLICY_VERSION,validateBilling,validateLiveInput,ID,TOKEN,problem} from './validate.mjs';
import {makeLiveSDK,createLivePayment} from './payment.mjs';

export async function acquireLiveLock(database,{makeClient=()=>createDatabaseClient(database)}={}){
  const client=makeClient();let held=false,lost=false;
  const onLoss=()=>{lost=true;held=false;};client.on?.('error',onLoss);client.on?.('end',onLoss);
  try{await client.connect();const r=await client.query("SELECT pg_try_advisory_lock(hashtext('reader_alipay_live'),hashtext('worker')) AS acquired");if(r.rows[0]?.acquired!==true||lost)throw Error('Live worker unavailable');held=true;}
  catch(error){await client.end().catch(()=>{});throw error;}
  return {assert(){if(!held||lost)throw problem(503,'订单服务暂时不可用，请稍后再试。');},healthy(){return held&&!lost;},async close(){held=false;await client.end().catch(()=>{});}};
}
function access(id,token){if(!ID.test(id||'')||!TOKEN.test(token||''))throw problem(404,'订单不存在或取件码无效。');}
// One worker; reservation is durable before the first request, and interruptions
// fail for human refund handling rather than generating duplicate paid audio.
export async function createLiveOrders(config,{store,storage,guard=()=>{},healthy=()=>true,ffmpeg='ffmpeg',synthesize=synthesizeAzure,merge=mergeMp3,intervalMs=8000,log=console}={}){
  if(!store||!storage||!config.azure?.key||config.azure.mode!=='live-s0')throw Error('Live orders require isolated S0 configuration');
  let closed=false,running=null,working=false,failed=false;
  const workRoot=await fs.mkdtemp(path.join(os.tmpdir(),'reader-live-'));
  const allowed=()=>{if(closed)throw problem(503,'订单服务维护中。');guard();};
  const accepting=()=>!closed&&healthy()&&!failed&&config.acceptNew===true;
  function publicConfig(){return {enabled:!closed&&healthy(),acceptNew:accepting(),mode:'alipay-live',tiers:LIVE_TIERS,maxChars:LIVE_TIERS.at(-1).maxChars,policyVersion:POLICY_VERSION,downloadHours:24,maxDownloads:LIVE_DOWNLOADS,pilotMax:LIVE_MAX_ORDERS,dailyMax:LIVE_DAILY_ORDERS};}
  async function cleanup(){allowed();await store.cleanupExpired();for(const {id,manifest} of await store.pendingAudioCleanup()){allowed();try{await storage.deleteFile(manifest);await storage.assertDeleted(manifest);allowed();await store.clearCleanedAudio(id,manifest);}catch{failed=true;log.warn('LIVE audio cleanup needs operator review');}}}
  async function run(id){let dir;
    try{
      allowed();const job=await store.claim(id);if(!job)return;
      working=true;const input=validateExport({...job,rightsConfirmed:true});validateBilling(input);
      dir=await fs.mkdtemp(path.join(workRoot,id+'-'));const names=[];let size=0;const signal=AbortSignal.timeout(20*60*1000);
      for(let i=0;i<input.chunks.length;i++){
        allowed();signal.throwIfAborted();const audio=await synthesize({text:input.chunks[i],voice:input.voice,speed:input.speed,config:config.azure,signal});allowed();
        if(!Buffer.isBuffer(audio)||!audio.length||audio.length>4*1024*1024)throw Error('Invalid audio');size+=audio.length;if(size>MAX_AUDIO_BYTES)throw Error('Audio budget exceeded');
        const name='seg-'+String(i+1).padStart(4,'0')+'.mp3';await fs.writeFile(path.join(dir,name),audio,{mode:0o600,flag:'wx'});names.push(name);await store.updateProgress(id,i+1);
      }
      const output=await merge(dir,names,{ffmpeg},signal);allowed();const manifest=await storage.prepareFile(id,output.output);if(output.bytes>MAX_AUDIO_BYTES||output.bytes!==manifest.bytes)throw Error('Audio size mismatch');
      await store.stageAudio(id,manifest);allowed();await storage.uploadPrepared(output.output,manifest);
      for await(const chunk of storage.readFile(manifest)){void chunk;allowed();}
      await store.ready(id,manifest.bytes,manifest);log.info('LIVE audio ready '+id);
    }catch{failed=true;try{await store.fail(id);}catch{}log.warn('LIVE order requires operator review '+id);}
    finally{working=false;if(dir)await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});}
  }
  function kick(){if(closed||running)return running;running=(async()=>{await cleanup();let id;while(!closed&&(allowed(),id=await store.nextQueued()))await run(id);})().catch(()=>{failed=true;log.warn('LIVE order queue temporarily unavailable');}).finally(()=>{running=null;});return running;}
  // Existing paid orders still fulfill when new orders are disabled. Never erase
  // a paid attempt on restart; a failed order is visible for refund review.
  try{allowed();await store.recoverCheckout();await store.recoverInterrupted();await cleanup();}catch(error){await fs.rm(workRoot,{recursive:true,force:true}).catch(()=>{});throw error;}
  const timer=setInterval(kick,intervalMs);timer.unref?.();void kick();
  async function create(body,token){allowed();if(!accepting())throw problem(503,'单次购买暂时关闭，请稍后再试。');access(body?.id,token);validateLiveInput(body);return store.create(body,token);}
  async function status(id,token){allowed();access(id,token);return store.status(id,token);}
  async function acceptVerifiedPayment(event){allowed();const result=await store.recordVerifiedPayment(event);void kick();return result;}
  async function download(id,token){allowed();access(id,token);const file=await store.authorizeDownload(id,token);if(!file.manifest||file.manifest.bytes!==file.bytes)throw problem(503,'音频尚未就绪。');return {bytes:file.bytes,stream:storage.readFile(file.manifest)};}
  async function close(){closed=true;clearInterval(timer);await running;await fs.rm(workRoot,{recursive:true,force:true}).catch(()=>{});}
  return {store,publicConfig,create,status,acceptVerifiedPayment,download,kick,accepting,working:()=>working,close};
}
export async function startLiveRuntime(config,{makeSDK=makeLiveSDK,makeStore=createPostgresOrderStore,makeStorage=createStorage,verifyBucket=verifyPrivateBucket,makeLock=acquireLiveLock}={}){
  await verifyBucket(config.database,{bucket:LIVE_BUCKET});const lock=await makeLock(config.database);let store,storage,orders,timer,active=null,stopped=false,closed=false;
  try{
    store=await makeStore(config.database,Buffer.from(config.dataKey,'hex'),{schema:LIVE_SCHEMA});storage=makeStorage(config.storage,{bucket:LIVE_BUCKET});
    // A read-only private-bucket probe ensures S3 credentials work before taking money.
    await storage.checkAccess();
    const sdk=makeSDK(config.alipay);
    orders=await createLiveOrders(config,{store,storage,guard:()=>lock.assert(),healthy:()=>lock.healthy()});
    const payment=createLivePayment({sdk,config:config.alipay,orders,origin:config.origin});
    function reconcile(){if(stopped||active||!lock.healthy())return;active=(async()=>{for(const id of await store.dueAlipayChecks(4)){if(stopped)break;try{await payment.reconcile(id);}catch{}}})().catch(()=>console.warn('LIVE payment reconciliation temporarily unavailable')).finally(()=>{active=null;});}
    timer=setInterval(reconcile,10_000);timer.unref?.();reconcile();
    return {orders,payment,healthy:()=>lock.healthy(),async close(){if(closed)return;closed=true;stopped=true;clearInterval(timer);await active;await orders.close();await store.close();storage.close();await lock.close();}};
  }catch(error){stopped=true;clearInterval(timer);await orders?.close().catch(()=>{});await store?.close().catch(()=>{});storage?.close();await lock.close();throw error;}
}
