import {Client} from 'pg';
import {X509Certificate} from 'node:crypto';

export function normalizeRootCertificate(input){
  try{
    if((typeof input!=='string'&&!Buffer.isBuffer(input))||input.length>100_000)throw new Error();
    const cert=new X509Certificate(input);
    if(!cert.ca)throw new Error();
    return cert.toString();
  }catch{throw new Error('SSL 证书格式不正确，请从 Supabase 数据库设置下载根证书。');}
}

const hostPattern=/^[a-z0-9-]+\.pooler\.supabase\.com$/;
const userPattern=/^postgres\.[a-z0-9]{20}$/;
export function parseSessionPooler(raw){
  // Accept only the dashboard's exact shared session-pooler endpoint. Never
  // accept arbitrary hosts, transaction mode, or a URL that disables TLS.
  const match=String(raw).trim().match(/^postgres(?:ql)?:\/\/(postgres\.[a-z0-9]{20}):[^@\s]+@([a-z0-9-]+\.pooler\.supabase\.com):5432\/postgres(?:\?sslmode=(?:require|verify-ca|verify-full))?$/);
  if(!match)throw new Error('请在 Connect 中选择 Session pooler（端口 5432），复制完整 URI。不要选 Direct 或 Transaction pooler。');
  return {user:match[1],host:match[2],port:5432,database:'postgres'};
}
export function validatedConfig(config){
  if(!config||!hostPattern.test(config.host||'')||!userPattern.test(config.user||'')||config.port!==5432||config.database!=='postgres') throw new Error('数据库连接地址不是预期的 Supabase Session pooler。');
  const password=config.password;
  if(typeof password!=='string'||password.length<6||password.length>512||/[\r\n\0]/.test(password)||/^\[YOUR-.*PASSWORD\]$/.test(password)||/^postgres(?:ql)?:\/\//.test(password))throw new Error('未读取到有效的数据库密码，请只复制创建数据库时保存的密码。');
  if(config.ca!==undefined){
    if(typeof config.ca!=='string')throw new Error('SSL 证书格式不正确。');
    config={...config,ca:normalizeRootCertificate(config.ca)};
  }
  return {user:config.user,host:config.host,port:5432,database:'postgres',password,...(config.ca?{ca:config.ca}:{})};
}
export function databaseOptions(input){
  const {ca,...config}=validatedConfig(input);
  return {...config,ssl:{rejectUnauthorized:true,...(ca?{ca}:{})},connectionTimeoutMillis:12_000,statement_timeout:8000,query_timeout:10000,application_name:'long-read-local-setup'};
}
export function createDatabaseClient(input,{ClientImpl=Client}={}){
  return new ClientImpl(databaseOptions(input));
}
export async function verifyConnection(input,{ClientImpl=Client}={}){
  const client=createDatabaseClient(input,{ClientImpl});
  try{
    await client.connect();
    const result=await client.query('SELECT 1 AS ok');
    if(result.rows?.[0]?.ok!==1)throw new Error('Database probe failed');
  }finally{await client.end().catch(()=>{});}
}
export function safeConnectionError(error){
  const code=error?.code||'';
  if(['28P01','28000'].includes(code))return '数据库密码或账号验证失败，请确认复制的是本项目数据库密码。';
  if(/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code))return 'TLS 证书验证未通过。请从 Supabase 数据库设置下载根证书，再使用 --downloaded-ca 自动读取下载的证书，或 --ca 指定文件；不会关闭证书验证。';
  if(['ETIMEDOUT','ECONNREFUSED','EAI_AGAIN','ENOTFOUND','ECONNRESET','ENETUNREACH'].includes(code))return '暂时无法连接数据库。请确认项目已准备就绪、网络正常，且使用 Session pooler。';
  return '连接验证失败，请检查项目是否已就绪、Session pooler 地址、密码及 SSL 证书。';
}
