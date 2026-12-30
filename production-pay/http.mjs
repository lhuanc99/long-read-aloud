import {pipeline} from 'node:stream/promises';
import {Readable} from 'node:stream';
import {readLiveConfig,problem,ORIGIN,ID} from './validate.mjs';
import {startLiveRuntime} from './runtime.mjs';

const disabled={enabled:false,acceptNew:false,mode:'preview',tiers:[]};
function json(res,status,data){res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(data));}
function plain(res,status,data){res.writeHead(status,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'});res.end(data);}
async function raw(req,max,type){if((req.headers['content-type']||'').split(';')[0].trim().toLowerCase()!==type)throw problem(415,'请求格式不正确。');if(Number(req.headers['content-length'])>max)throw problem(413,'请求过大。');let size=0;const chunks=[];for await(const chunk of req){size+=chunk.length;if(size>max)throw problem(413,'请求过大。');chunks.push(chunk);}return Buffer.concat(chunks).toString('utf8');}
async function jsonBody(req,max){const data=await raw(req,max,'application/json');try{const body=JSON.parse(data);if(!body||typeof body!=='object'||Array.isArray(body))throw Error();return body;}catch{throw problem(400,'请求格式不正确。');}}
export function parseNotify(text){const out=Object.create(null);for(const [k,v] of new URLSearchParams(text)){if(!/^[a-zA-Z0-9_]{1,64}$/.test(k)||Object.hasOwn(out,k))throw problem(400,'通知参数不正确。');out[k]=v;}return out;}
export function createLiveHttp({getRuntime,origin=ORIGIN,log=console}){
  // Global bounded request pressure. Never log request bodies, URLs or capabilities.
  let since=0,count=0,active=0;
  async function limited(action){const now=Date.now();if(now-since>=60_000){since=now;count=0;}if(count>=180||active>=8)throw problem(429,'订单服务繁忙，请稍后重试。');count++;active++;try{return await action();}finally{active--;}}
  async function route(req,res){const method=req.method,p=req.url?.split('?')[0]||'';if(!p.startsWith('/api/live-orders/'))return false;
    const runtime=getRuntime();
    if(p==='/api/live-orders/config'&&method==='GET'){json(res,200,runtime?.healthy()?runtime.orders.publicConfig():disabled);return true;}
    if(p==='/api/live-orders/notify'&&method==='POST'){
      try{if(!runtime?.healthy())throw Error();const data=parseNotify(await raw(req,64*1024,'application/x-www-form-urlencoded'));const result=await limited(()=>runtime.payment.notify(data));plain(res,200,result==='success'?'success':'failure');}
      catch{plain(res,503,'failure');}return true;
    }
    if(!runtime?.healthy()){json(res,503,{error:'正式下载暂未开放或正在维护，请稍后重试。'});return true;}
    try{
      if(req.headers['sec-fetch-site']==='cross-site'||(req.headers.origin&&req.headers.origin!==origin))throw problem(403,'不允许跨站请求。');
      const token=req.headers['x-order-token'];
      if(p==='/api/live-orders/create'&&method==='POST'){await limited(async()=>{const body=await jsonBody(req,400*1024);json(res,201,await runtime.orders.create(body,token));});return true;}
      const m=p.match(/^\/api\/live-orders\/([a-f0-9-]{36})(?:\/(checkout|file))?$/);if(!m||!ID.test(m[1]))throw problem(404,'订单入口不存在。');const [,id,action]=m;
      if(method==='GET'&&!action){await limited(async()=>json(res,200,await runtime.orders.status(id,token)));return true;}
      if(method==='POST'&&action==='checkout'){await limited(async()=>{await jsonBody(req,256);if(!runtime.orders.accepting())throw problem(503,'目前暂停新付款，请稍后再试。');json(res,200,await runtime.payment.checkout(id,token));});return true;}
      if(method==='GET'&&action==='file'){await limited(async()=>{const file=await runtime.orders.download(id,token);res.writeHead(200,{'Content-Type':'audio/mpeg','Content-Length':file.bytes,'Content-Disposition':'attachment; filename="long-read-aloud.mp3"','Cache-Control':'no-store'});await pipeline(Readable.from(file.stream),res);});return true;}
      throw problem(405,'请求方法错误。');
    }catch(error){if(!res.headersSent)json(res,error.status||500,{error:error.status?error.message:'订单服务暂时不可用，请稍后重试。'});else res.destroy();if(!error.status)log.warn('LIVE request failed');return true;}
  }
  return {route};
}
export function startLiveService(env){let runtime=null,timer=null,stopped=false,starting=null;let config;
  try{config=readLiveConfig(env);}catch{console.error('LIVE payment disabled: invalid or unconfirmed configuration');}
  async function ensure(){if(stopped||!config||starting||runtime?.healthy())return;starting=(async()=>{try{if(runtime){await runtime.close();runtime=null;}runtime=await startLiveRuntime(config);console.log('LIVE payment backend ready; new orders '+(config.acceptNew?'enabled':'disabled'));}catch{console.warn('LIVE payment backend unavailable; new orders disabled');}})().finally(()=>{starting=null;});return starting;}
  if(config){timer=setInterval(ensure,60_000);timer.unref?.();void ensure();}
  return {...createLiveHttp({getRuntime:()=>runtime}),async close(){stopped=true;clearInterval(timer);await starting;await runtime?.close();}};
}
