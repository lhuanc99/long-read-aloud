import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { RequestError } from './safety.js';
import { createOrderStore, PAYMENT_METHODS } from './order-store.js';
import { splitExportText, mergeMp3, EXPORT_TIERS } from './mp3-export.js';

// Deliberately impossible to enable on a public/production listener.
export function readOrderSandboxConfig(env, host) {
  const token=env.MP3_ORDER_SANDBOX_TOKEN||'';
  const key=env.MP3_ORDER_DATA_KEY||'';
  const directory=env.MP3_ORDER_DATA_DIR||'';
  const enabled=env.MP3_ORDER_MODE==='local-sandbox' && ['127.0.0.1','::1'].includes(host) &&
    !env.RENDER && env.NODE_ENV!=='production' && token.length>=32 && !/\s/.test(token) &&
    /^[a-f0-9]{64}$/i.test(key) && path.isAbsolute(directory);
  return { enabled, token, key, directory, ffmpeg:env.FFMPEG_PATH||'ffmpeg' };
}
export async function silentSegment(output, config) {
  await new Promise((resolve,reject)=>{
    const child=spawn(config.ffmpeg,['-nostdin','-hide_banner','-loglevel','error','-f','lavfi','-i','anullsrc=r=24000:cl=mono','-t','0.25','-b:a','48k','-c:a','libmp3lame','-y',output],{stdio:'ignore',timeout:30000});
    child.once('error',reject);
    child.once('close',code=>code===0?resolve():reject(new Error('Sandbox encode failed')));
  });
}

export function createOrderSandbox(config,{ generate=silentSegment, merge=mergeMp3, now=Date.now }={}) {
  const methods=config.mode==='alipay-test'?[{id:'alipay',label:'支付宝沙箱'}]:config.mode==='waffo-test'?[{id:'waffo',label:'支付宝 / 微信（Waffo 测试）'}]:config.mode==='fastspring-test'?[{id:'fastspring',label:'FastSpring 测试收银台'}]:PAYMENT_METHODS;
  const publicConfig=()=>({enabled:config.enabled,mode:config.enabled?(config.mode||'local-sandbox'):'preview',methods:config.enabled?methods:[],tiers:config.enabled?EXPORT_TIERS:[]});
  function authorize(header) {
    if (!config.enabled) throw new RequestError(503,'付费下载尚未开放。');
    const expected=Buffer.from('Bearer '+config.token), supplied=Buffer.from(typeof header==='string'?header:'');
    if (expected.length!==supplied.length || !timingSafeEqual(expected,supplied)) throw new RequestError(401,'测试口令不正确。');
  }
  if (!config.enabled) return {publicConfig,authorize};
  const store=createOrderStore(config.directory,Buffer.from(config.key,'hex'),{now});
  const audioDir=path.join(config.directory,'audio'), workDir=path.join(config.directory,'work');
  const output=id=>path.join(audioDir,id+'.mp3');
  let running=null, closed=false;
  const prepare=Promise.all([fs.mkdir(audioDir,{recursive:true,mode:0o700}),fs.mkdir(workDir,{recursive:true,mode:0o700})]);
  async function cleanup() {
    await prepare;
    for(const id of store.cleanupExpired()) await fs.rm(output(id),{force:true}).catch(()=>{});
  }
  async function run(id) {
    let directory;
    try {
      const job=store.claim(id);
      if (!job) return;
      await prepare;
      directory=await fs.mkdtemp(path.join(workDir,id+'-'));
      const chunks=splitExportText(job.text);
      const names=[];
      for(let i=0;i<chunks.length;i++) {
        const name='seg-'+String(i+1).padStart(4,'0')+'.mp3';
        // In sandbox mode text is never sent to any TTS provider.
        await generate(path.join(directory,name),config);
        names.push(name); store.updateProgress(id,i+1);
      }
      const result=await merge(directory,names,config,AbortSignal.timeout(120000));
      await fs.chmod(result.output,0o600);
      await fs.rename(result.output,output(id));
      store.ready(id,result.bytes);
    } catch {
      store.fail(id);
    } finally {
      if(directory) await fs.rm(directory,{recursive:true,force:true}).catch(()=>{});
    }
  }
  function kick() {
    if (running || closed) return;
    running=(async()=>{
      let id;
      while(!closed && (id=store.nextQueued())) await run(id);
    })().catch(()=>console.error('Sandbox queue temporarily unavailable')).finally(()=>{running=null;});
  }
  store.recoverInterrupted();
  void cleanup().catch(()=>{});
  kick();
  const timer=setInterval(()=>{ if(!closed) void cleanup().catch(()=>{}); },60000); timer.unref?.();
  function create(body,token) { if(!methods.some(method=>method.id===body.provider)) throw new RequestError(400,'请选择支持的付款方式。'); return store.create(body,token); }
  function confirm(id,token) { if(['fastspring-test','waffo-test','alipay-test'].includes(config.mode)) throw new RequestError(403,'此模式只能接收支付平台服务端核对结果。'); const order=store.confirmSandbox(id,token); kick(); return order; }
  function acceptVerifiedPayment(event) { const order=store.recordVerifiedPayment(event); kick(); return order; }
  function retry(id,token) { const order=store.retry(id,token); kick(); return order; }
  async function download(id,token) {
    const file=store.authorizeDownload(id,token);
    const filePath=output(id);
    const stats=await fs.stat(filePath).catch(()=>null);
    if(!stats?.isFile() || stats.size!==file.bytes) throw new RequestError(503,'测试音频暂不可用，订单记录已保留。');
    return {path:filePath,bytes:file.bytes};
  }
  async function close() { closed=true; clearInterval(timer); await running; await prepare; store.close(); }
  return { publicConfig,authorize,create,status:store.status,confirm,retry,download,close,store,acceptVerifiedPayment };
}
