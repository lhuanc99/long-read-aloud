import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMp3Manager, readExportConfig, splitExportText, validateExport, speechSsml, synthesizeAzure, mergeMp3 } from './mp3-export.js';
import { execFileSync } from 'node:child_process';

const config = { enabled:true, token:'TEST-ONLY-not-a-real-secret-0123456789', key:'dummy-not-a-real-key', region:'eastasia', ffmpeg:process.env.FFMPEG_PATH || 'ffmpeg' };
const auth = `Bearer ${config.token}`;
const request = (text, extra={}) => ({ text, voice:'zh-CN-XiaoxiaoNeural', speed:1, rightsConfirmed:true, ...extra });
async function waitFor(manager, id, wanted) {
  for (let i=0;i<200;i++) {
    const job = manager.status(id,auth);
    if (job.status === wanted) return job;
    if (job.status === 'failed') throw new Error(job.error);
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  throw new Error(`Task failed to become ${wanted}`);
}

test('preview is the default; paid-tier acknowledgment and strong private test token are required', () => {
  assert.equal(readExportConfig({}).enabled,false);
  const params = {MP3_EXPORT_MODE:'private-test',AZURE_SPEECH_PAID_TIER_CONFIRMED:'yes',AZURE_SPEECH_REGION:'eastasia',AZURE_SPEECH_KEY:'fake',MP3_EXPORT_TEST_TOKEN:'x'.repeat(32)};
  assert.equal(readExportConfig(params).enabled,true);
  assert.equal(readExportConfig({...params,RENDER:'true'}).enabled,false);
  assert.equal(readExportConfig({...params,NODE_ENV:'production'}).enabled,false);
  assert.equal(readExportConfig({...params,AZURE_SPEECH_PAID_TIER_CONFIRMED:'no'}).enabled,false);
  assert.equal(readExportConfig({...params,MP3_EXPORT_TEST_TOKEN:'123'}).enabled,false);
  assert.equal(readExportConfig({...params,AZURE_SPEECH_REGION:'evil.example.com'}).enabled,false);
  assert.equal(readExportConfig({...params,MP3_EXPORT_MODE:'public'}).enabled,false);
});
test('price boundaries, Unicode, rights, voice and speed are validated on the server', () => {
  for (const [n,cents] of [[1,290],[3000,290],[3001,690],[10000,690],[10001,1490],[30000,1490]]) assert.equal(validateExport(request('字'.repeat(n))).priceCents,cents);
  assert.equal(validateExport(request(' 😀中文 ')).chars,3);
  for (const body of [request(' '),request('字'.repeat(30001)),request('文',{voice:'unknown'}),request('文',{speed:0}),request('文',{speed:1.23}),request('文',{rightsConfirmed:false}),request('文\u0000')]) assert.throws(()=>validateExport(body));
});
test('long article split preserves all text, punctuation, line breaks and Unicode', () => {
  const text = '第一段。！？\n\n' + '文章😀'.repeat(1600) + '末尾！';
  const chunks = splitExportText(text);
  assert.equal(chunks.join(''),text); assert.ok(chunks.length>1);
  assert.ok(chunks.every(chunk=>Array.from(chunk).length<=600));
});
test('SSML safely escapes markup and reflects voice and speed', () => {
  const ssml = speechSsml('甲&<audio>"\'乙','zh-CN-XiaoxiaoNeural',1.2);
  assert.match(ssml,/xml:lang="zh-CN"/);
  assert.match(ssml,/name="zh-CN-XiaoxiaoNeural"/);
  assert.match(ssml,/rate="\+20%"/);
  assert.match(ssml,/甲&amp;&lt;audio&gt;&quot;&apos;乙/);
  assert.equal(ssml.includes('<audio>'),false);
});
test('Azure adapter uses official regional endpoint and MP3 audio format, not Edge', async () => {
  let captured;
  const result = await synthesizeAzure({text:'测试',voice:'zh-CN-XiaoxiaoNeural',speed:1,config,signal:new AbortController().signal,fetchImpl:async (...args)=>{
    captured=args; return new Response(Uint8Array.from([1,2,3]),{headers:{'content-type':'audio/mpeg'}});
  }});
  assert.equal(captured[0],'https://eastasia.tts.speech.microsoft.com/cognitiveservices/v1');
  assert.equal(captured[1].headers['X-Microsoft-OutputFormat'],'audio-24khz-48kbitrate-mono-mp3');
  assert.equal(captured[1].headers['Ocp-Apim-Subscription-Key'],config.key);
  assert.equal(captured[1].redirect,'error'); assert.deepEqual([...result],[1,2,3]);
  await assert.rejects(synthesizeAzure({text:'test',voice:'zh-CN-XiaoxiaoNeural',speed:1,config,signal:new AbortController().signal,fetchImpl:async()=>new Response('secret upstream details',{status:401})}),/商业语音生成暂时失败/);
});
test('public preview cannot generate; config never exposes key or token', async () => {
  const manager = createMp3Manager({...config,enabled:false}, {synthesize:async()=>{throw Error('must not synthesize');}});
  try { const publicConfig = manager.publicConfig(); assert.equal(publicConfig.enabled,false); assert.deepEqual(publicConfig.tiers,[]); assert.equal(publicConfig.token,undefined); assert.equal(publicConfig.key,undefined);
    await assert.rejects(manager.start(request('测试'),auth),{status:503});
    assert.throws(()=>manager.download('fake',auth),{status:503});
  } finally { await manager.dispose(); }
});
test('private test requires authorization, reuses same job and file, orders each chunk, prevents cross-parameter reuse and expires', async () => {
  let synthesisCount=0; const spoken=[]; let clock=1000; let release;
  const gate = new Promise(resolve=>{release=resolve;});
  const manager = createMp3Manager(config,{now:()=>clock,ttl:1000,synthesize:async({text})=>{spoken.push(text);synthesisCount++;await gate;return Buffer.from(text);},merge:async(dir,names)=>{
    const buffers = await Promise.all(names.map(name=>fs.readFile(path.join(dir,name))));const output=path.join(dir,'complete.mp3');const file=Buffer.concat(buffers);await fs.writeFile(output,file);return {output,bytes:file.length};
  }});
  try {
    const text='首段。'.repeat(240)+'尾段！';
    await assert.rejects(manager.start(request(text),'Bearer wrong'),{status:401});
    const first=await manager.start(request(text),auth);
    const duplicate=await manager.start(request(text),auth);
    assert.equal(first.id,duplicate.id); assert.throws(()=>manager.download(first.id,auth),{status:409});
    await assert.rejects(manager.start(request('不同文章'),auth),{status:429});
    release(); const ready=await waitFor(manager,first.id,'ready');
    assert.deepEqual(spoken,splitExportText(text));
    assert.equal(ready.current,ready.total); const generated=synthesisCount;
    const download=manager.download(first.id,auth); assert.equal((await fs.readFile(download.path)).toString(),text);
    assert.equal(manager.download(first.id,auth).path,download.path);
    assert.throws(()=>manager.download(first.id,'Bearer wrong'),{status:401});
    assert.equal((await manager.start(request(text),auth)).id,first.id); assert.equal(synthesisCount,generated);
    const second=await manager.start(request(text,{speed:1.1}),auth); assert.notEqual(second.id,first.id); await waitFor(manager,second.id,'ready');
    assert.equal(synthesisCount,generated*2);
    clock+=1100; await manager.prune(); assert.throws(()=>manager.download(first.id,auth),{status:404});
    await assert.rejects(fs.stat(download.path),{code:'ENOENT'});
  } finally { await manager.dispose(); }
});
test('partial failure cannot be downloaded and concurrent job lock is released', async () => {
  let calls=0;
  const manager=createMp3Manager(config,{synthesize:async()=>{calls++;throw Error('mock failure');}});
  try { const task=await manager.start(request('测试'),auth);
    for(let i=0;i<100&&manager.status(task.id,auth).status!=='failed';i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(manager.status(task.id,auth).status,'failed'); assert.throws(()=>manager.download(task.id,auth),{status:409});
    const retry=await manager.start(request('测试'),auth); assert.notEqual(retry.id,task.id);
    for(let i=0;i<100&&manager.status(retry.id,auth).status!=='failed';i++) await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(calls,2);
  } finally { await manager.dispose(); }
});
let ffmpegReady=false;
try { execFileSync(config.ffmpeg,['-version'],{stdio:'ignore'}); ffmpegReady=true; } catch {}
test('real FFmpeg merges three individual MP3 files into a valid continuous audio file', {skip:!ffmpegReady}, async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'reader-mp3-merge-test-'));
  try {
    const lengths=[0.5,0.8,1.2]; const names=[];
    for(let i=0;i<lengths.length;i++) { const name=`seg-${i}.mp3`; names.push(name);
      execFileSync(config.ffmpeg,['-nostdin','-hide_banner','-loglevel','error','-f','lavfi','-i','anullsrc=r=24000:cl=mono','-t',String(lengths[i]),'-c:a','libmp3lame','-b:a','48k',path.join(dir,name)],{stdio:'ignore'});
    }
    const result=await mergeMp3(dir,names,config,new AbortController().signal);
    assert.ok(result.bytes>0);
    const decoded=execFileSync(config.ffmpeg,['-nostdin','-hide_banner','-loglevel','error','-i',result.output,'-f','s16le','-ac','1','-ar','24000','pipe:1']);
    const seconds=decoded.length/48000;
    assert.ok(seconds>=2.3&&seconds<2.8,`unexpected duration ${seconds}`);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test('F0 is explicitly local-only, selects only the free key and never falls back to paid', () => {
  const config={ MP3_EXPORT_MODE:'local-free-test',AZURE_SPEECH_FREE_KEY:'free-local-test',AZURE_SPEECH_FREE_REGION:'eastus',AZURE_SPEECH_KEY:'paid-private-test',AZURE_SPEECH_REGION:'eastus',AZURE_SPEECH_PAID_TIER_CONFIRMED:'yes',MP3_EXPORT_TEST_TOKEN:'x'.repeat(32) };
  const free=readExportConfig(config,'127.0.0.1');
  assert.equal(free.enabled,true);assert.equal(free.key,'free-local-test');assert.equal(free.mode,'local-free-test');
  assert.equal(readExportConfig(config,'0.0.0.0').enabled,false);
  assert.equal(readExportConfig({...config,RENDER:'true'},'127.0.0.1').enabled,false);
  assert.equal(readExportConfig({...config,NODE_ENV:'production'},'127.0.0.1').enabled,false);
  assert.equal(readExportConfig({...config,AZURE_SPEECH_FREE_KEY:''},'127.0.0.1').enabled,false);
  assert.equal(readExportConfig({...config,AZURE_SPEECH_FREE_KEY:config.AZURE_SPEECH_KEY},'127.0.0.1').enabled,false);
  const paid=readExportConfig({...config,MP3_EXPORT_MODE:'private-test'},'127.0.0.1');
  assert.equal(paid.enabled,true);assert.equal(paid.key,'paid-private-test');
  assert.equal(readExportConfig({...config,MP3_EXPORT_MODE:'private-test',AZURE_SPEECH_KEY:''},'127.0.0.1').enabled,false);
});
