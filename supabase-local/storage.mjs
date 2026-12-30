import {S3Client,PutObjectCommand,GetObjectCommand,HeadObjectCommand,DeleteObjectCommand,ListObjectsV2Command} from '@aws-sdk/client-s3';
import {createHash,randomUUID} from 'node:crypto';
import {open} from 'node:fs/promises';
import {createDatabaseClient,validatedConfig} from './connection.mjs';

export const BUCKET='reader-mp3-sandbox';
export const LIVE_BUCKET='reader-mp3-production';
function namespaceFor(bucket){if(bucket===BUCKET)return 'sandbox';if(bucket===LIVE_BUCKET)return 'live';throw storageError('存储桶不在允许列表。');}
export const CHUNK_BYTES=8*1024*1024;
const MAX_BYTES=128*1024*1024;
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
function storageError(message){return new Error(message);}
export function storageLocation(database){
  const db=validatedConfig(database);
  const match=db.host.match(/^aws-\d+-([a-z]{2}(?:-[a-z0-9]+)+-\d+)\.pooler\.supabase\.com$/);
  if(!match)throw storageError('无法从 Session pooler 确认存储区域。');
  return {projectRef:db.user.slice('postgres.'.length),region:match[1]};
}
export function validatedStorageConfig(input,{bucket=BUCKET}={}){
  namespaceFor(bucket);
  if(!input||!(/^[a-z0-9]{20}$/).test(input.projectRef||'')||!(/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/).test(input.region||'')||input.bucket!==bucket)throw storageError('存储项目或存储桶配置无效。');
  for(const value of [input.accessKeyId,input.secretAccessKey])if(typeof value!=='string'||!(/^[A-Za-z0-9+/_=-]{16,256}$/).test(value))throw storageError('S3 密钥格式不正确，请复制完整密钥。');
  return {projectRef:input.projectRef,region:input.region,bucket,accessKeyId:input.accessKeyId,secretAccessKey:input.secretAccessKey};
}
// Check Storage metadata via the already configured database before any upload.
// No Storage policies are created, and no public permission is granted.
export async function verifyPrivateBucket(database,{makeClient=()=>createDatabaseClient(database),bucket=BUCKET}={}){
  namespaceFor(bucket);const client=makeClient();try{
    await client.connect();const row=(await client.query('SELECT id, public, file_size_limit, allowed_mime_types FROM storage.buckets WHERE id=$1',[bucket])).rows[0];
    if(!row||row.public!==false)throw storageError('请先创建指定的私有存储桶，Public bucket 必须关闭。');
    if(row.file_size_limit!==null&&row.file_size_limit!==undefined&&Number(row.file_size_limit)<CHUNK_BYTES)throw storageError('存储桶文件大小限制至少需要 8 MB。');
    if(row.allowed_mime_types?.length&&!row.allowed_mime_types.includes('audio/mpeg')&&!row.allowed_mime_types.includes('audio/*')&&!row.allowed_mime_types.includes('*/*'))throw storageError('存储桶需要允许 audio/mpeg 文件。');
    const policies=(await client.query("SELECT policyname FROM pg_policies WHERE schemaname='storage' AND tablename IN ('objects','buckets') AND roles && ARRAY['public','anon','authenticated']::name[]")).rows;
    if(policies.length)throw storageError('检测到客户端存储访问策略，需要先人工核对，暂不上传。');
  }finally{await client.end().catch(()=>{});}
}
export function chunkPlan(size,chunkSize=CHUNK_BYTES){
  if(!Number.isSafeInteger(size)||size<1||size>MAX_BYTES||!Number.isSafeInteger(chunkSize)||chunkSize<1||chunkSize>CHUNK_BYTES)throw storageError('音频文件大小不符合测试限制。');
  const chunks=[];for(let offset=0,index=0;offset<size;offset+=chunkSize,index++)chunks.push({index,offset,bytes:Math.min(chunkSize,size-offset)});return chunks;
}
function keyFor(id,generation,index,namespace){return `${namespace}/${id}/${generation}/part-${String(index).padStart(4,'0')}.mp3`;}
export function validateManifest(m,{bucket=BUCKET}={}){
  const namespace=namespaceFor(bucket);
  if(!m||!UUID.test(m.id||'')||!UUID.test(m.generation||'')||!Array.isArray(m.chunks)||!Number.isSafeInteger(m.bytes)||m.bytes<1||m.bytes>MAX_BYTES)throw storageError('音频清单无效。');
  const plan=chunkPlan(m.bytes);if(plan.length!==m.chunks.length)throw storageError('音频清单无效。');
  for(const item of plan){const c=m.chunks[item.index];if(c?.key!==keyFor(m.id,m.generation,item.index,namespace)||c.bytes!==item.bytes||!(/^[a-f0-9]{64}$/).test(c.sha256||''))throw storageError('音频清单无效。');}return m;
}
export function createStorage(input,{ClientImpl=S3Client,fetchImpl=fetch,bucket=BUCKET}={}){
  const config=validatedStorageConfig(input,{bucket}),namespace=namespaceFor(bucket);
  const validate=m=>validateManifest(m,{bucket});
  const endpoint=`https://${config.projectRef}.storage.supabase.co/storage/v1/s3`;
  const client=new ClientImpl({forcePathStyle:true,region:config.region,endpoint,credentials:{accessKeyId:config.accessKeyId,secretAccessKey:config.secretAccessKey},requestChecksumCalculation:'WHEN_REQUIRED',responseChecksumValidation:'WHEN_REQUIRED',maxAttempts:2});
  async function send(command){return client.send(command,{abortSignal:AbortSignal.timeout(60_000)});}
  const params=Key=>({Bucket:bucket,Key});
  const remove=key=>send(new DeleteObjectCommand(params(key)));
  async function prepareFile(id,file){
    if(!UUID.test(id||''))throw storageError('音频订单标识无效。');
    const generation=randomUUID(),handle=await open(file,'r'),chunks=[];
    try{const stat=await handle.stat();if(!stat.isFile())throw storageError('音频文件无效。');
      for(const item of chunkPlan(stat.size)){const bytes=Buffer.alloc(item.bytes),read=await handle.read(bytes,0,item.bytes,item.offset);if(read.bytesRead!==item.bytes)throw storageError('音频读取中断。');chunks.push({key:keyFor(id,generation,item.index,namespace),bytes:bytes.length,sha256:digest(bytes)});}
      return validate({id,generation,bytes:stat.size,chunks});
    }finally{await handle.close();}
  }
  // The caller can persist the immutable manifest before sending any bytes so
  // recovery can remove interrupted uploads even after a process restart.
  async function uploadPrepared(file,manifest){
    const m=validate(manifest),handle=await open(file,'r'),attempted=[];
    try{
      const stat=await handle.stat();if(!stat.isFile()||stat.size!==m.bytes)throw storageError('音频文件无效。');
      for(const item of chunkPlan(stat.size)){
        const bytes=Buffer.alloc(item.bytes),read=await handle.read(bytes,0,item.bytes,item.offset),chunk=m.chunks[item.index];
        if(read.bytesRead!==item.bytes||digest(bytes)!==chunk.sha256)throw storageError('音频内容已改变。');
        const key=chunk.key;attempted.push(key);
        await send(new PutObjectCommand({...params(key),Body:bytes,ContentLength:bytes.length,ContentType:'audio/mpeg',CacheControl:'private, no-store'}));
        const head=await send(new HeadObjectCommand(params(key)));if(head.ContentLength!==bytes.length)throw storageError('音频上传尺寸校验失败。');
      }
      return m;
    }catch(error){let failed=false;for(const key of attempted)try{await remove(key);}catch{failed=true;}if(failed)throw Object.assign(storageError('音频上传未完成，独立文件清理需重试。'),{storageCleanup:true,id:m.id,generation:m.generation});throw error;}
    finally{await handle.close();}
  }
  async function uploadFile(id,file){return uploadPrepared(file,await prepareFile(id,file));}
  async function* readFile(manifest){
    const m=validate(manifest);for(const chunk of m.chunks){
      const object=await send(new GetObjectCommand(params(chunk.key)));if(object.ContentLength!==undefined&&object.ContentLength!==chunk.bytes){object.Body?.destroy?.();throw storageError('存储文件尺寸不匹配。');}
      const parts=[];let count=0;try{for await(const part of object.Body){const bytes=Buffer.from(part);count+=bytes.length;if(count>chunk.bytes)throw storageError('存储文件尺寸不匹配。');parts.push(bytes);}}finally{object.Body?.destroy?.();}
      const bytes=Buffer.concat(parts);if(count!==chunk.bytes||digest(bytes)!==chunk.sha256)throw storageError('存储文件校验失败。');yield bytes;
    }
  }
  async function deleteFile(manifest){for(const chunk of validate(manifest).chunks)await remove(chunk.key);}
  async function assertNotPublic(manifest){
    for(const chunk of validate(manifest).chunks){const response=await fetchImpl(`https://${config.projectRef}.supabase.co/storage/v1/object/public/${bucket}/${chunk.key}`,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15_000)});await response.body?.cancel();if(response.ok||![400,401,403,404].includes(response.status))throw storageError('无法确认音频文件未被公开。');}
  }
  async function assertDeleted(manifest){for(const chunk of validate(manifest).chunks){try{await send(new HeadObjectCommand(params(chunk.key)));}catch(error){if(error?.$metadata?.httpStatusCode===404||['NotFound','NoSuchKey'].includes(error?.name))continue;throw error;}throw storageError('测试音频清理尚未确认。');}}
  async function checkAccess(){await send(new ListObjectsV2Command({Bucket:bucket,Prefix:namespace+'/',MaxKeys:1}));}
  return {prepareFile,uploadPrepared,uploadFile,readFile,deleteFile,assertNotPublic,assertDeleted,checkAccess,close:()=>client.destroy()};
}
export function safeStorageError(error){
  if(error?.storageCleanup)return '部分测试音频清理尚未确认，请联系我检查。';
  if(['AccessDenied','InvalidAccessKeyId','SignatureDoesNotMatch'].includes(error?.name)||[401,403].includes(error?.$metadata?.httpStatusCode))return '存储授权失败，请检查 S3 密钥、区域及 S3 开关。';
  if(['ENOTFOUND','ETIMEDOUT','ECONNREFUSED','EAI_AGAIN'].includes(error?.code)||error?.name==='AbortError')return '存储连接暂时不可用，请检查网络。';
  // Never echo arbitrary HTTP errors, signed URL parameters or secret values.
  return '存储测试未完成，请检查私有桶、S3 密钥及网络。';
}
