import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {createLiveOrders} from './runtime.mjs';
import {createLiveHttp} from './http.mjs';
import {POLICY_VERSION,ORIGIN} from './validate.mjs';
import http from 'node:http';
const id=randomUUID(),token='a'.repeat(64),audio=Buffer.from('synthetic test bytes');
const input={id,provider:'alipay',text:'付款后生成的测试文本。',voice:'zh-CN-XiaoxiaoNeural',speed:1,rightsConfirmed:true,termsConfirmed:true,policyVersion:POLICY_VERSION,expectedAmountCents:290};
function fixture({fail=false}={}){
 let state='locked',paid=false,calls=0,bytes=null,manifest=null;const log={warn(){},info(){}};
 const store={recoverCheckout:async()=>{},recoverInterrupted:async()=>{},cleanupExpired:async()=>{},pendingAudioCleanup:async()=>[],nextQueued:async()=>state==='queued'?id:null,create:async()=>({id,payment:'pending'}),status:async()=>({payment:paid?'paid':'pending',fulfillment:state}),recordVerifiedPayment:async()=>{if(!paid){paid=true;state='queued';}},claim:async()=>{assert.equal(paid,true);assert.equal(state,'queued');state='generating';return {...input,total:1};},updateProgress:async()=>{},stageAudio:async(i,m)=>{manifest=m;},ready:async(i,n,m)=>{assert.equal(m,manifest);assert.deepEqual(bytes,audio);state='ready';},fail:async()=>{state='failed';},authorizeDownload:async()=>{assert.equal(state,'ready');return {bytes:audio.length,manifest};}};
 const storage={prepareFile:async(i,file)=>({id:i,bytes:(await readFile(file)).length}),uploadPrepared:async(file,m)=>{assert.equal(manifest,m);bytes=await readFile(file);},async *readFile(m){assert.equal(m,manifest);yield bytes;}};
 const synthesize=async()=>{calls++;if(fail)throw Error('upstream failure');return audio;};
 const merge=async(dir,names)=>{const output=path.join(dir,'merged.mp3');await writeFile(output,await readFile(path.join(dir,names[0])));return {output,bytes:audio.length};};
 return {config:{azure:{mode:'live-s0',key:'test-only'},acceptNew:true},deps:{store,storage,synthesize,merge,log,intervalMs:60000},get calls(){return calls;},get state(){return state;}};
}
test('locked order does not synthesize; paid order becomes ready only after durable readback',async()=>{
 const f=fixture(),orders=await createLiveOrders(f.config,f.deps);
 try{assert.equal(orders.publicConfig().acceptNew,true);assert.equal('pilotMax' in orders.publicConfig(),false);assert.equal('dailyMax' in orders.publicConfig(),false);await orders.create(input,token);await orders.kick();assert.equal(f.calls,0);await orders.acceptVerifiedPayment({});await orders.kick();assert.equal(f.state,'ready');assert.equal(f.calls,1);
 const file=await orders.download(id,token),chunks=[];for await(const c of file.stream)chunks.push(c);assert.deepEqual(Buffer.concat(chunks),audio);
 await orders.acceptVerifiedPayment({});await orders.kick();assert.equal(f.calls,1);await assert.rejects(orders.download(id,'wrong'));
 }finally{await orders.close();}
});
test('failed synthesis does not retry or allow new orders',async()=>{
 const f=fixture({fail:true}),orders=await createLiveOrders(f.config,f.deps);
 try{await orders.kick();await orders.acceptVerifiedPayment({});await orders.kick();assert.equal(f.state,'failed');assert.equal(f.calls,1);assert.equal(orders.publicConfig().acceptNew,false);await orders.kick();assert.equal(f.calls,1);await assert.rejects(orders.create({...input,id:randomUUID()},token),e=>e.status===503);}
 finally{await orders.close();}
});
test('HTTP routes fail closed with no backend, reject cross-site create and unknown simulated-payment route',async()=>{
 let runtime=null,created=0;const router=createLiveHttp({getRuntime:()=>runtime,log:{warn(){}}});
 const server=http.createServer((req,res)=>void router.route(req,res));await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const base='http://127.0.0.1:'+server.address().port;
 try{
 const req=(suffix,opts)=>fetch(base+'/api/live-orders/'+suffix,opts);assert.equal((await (await req('config')).json()).enabled,false);assert.equal((await req('create',{method:'POST'})).status,503);
 runtime={healthy:()=>true,orders:{publicConfig:()=>({enabled:true,acceptNew:true}),create:async()=>{created++;return {id};}},payment:{notify:async()=>{throw Error('bad signature');}}};
 const opts={method:'POST',headers:{'Content-Type':'application/json','Origin':'https://example.org'},body:'{}'};assert.equal((await req('create',opts)).status,403);assert.equal(created,0);
 assert.equal((await req(id+'/simulate-payment',{...opts,headers:{...opts.headers,Origin:ORIGIN}})).status,404);
 assert.equal((await req('notify',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:'sign=fake'})).status,503);
 }finally{await new Promise(r=>server.close(r));}
});
