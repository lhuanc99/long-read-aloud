import {writeFile} from 'node:fs/promises';
import {RequestError} from '../safety.js';
import {validateExport,speechSsml,synthesizeAzure} from '../mp3-export.js';
export const SPEECH_SCHEMA='reader_alipay_speech_sandbox';
export const SPEECH_MAX_CHARS=200;
export const SPEECH_MAX_BILLABLE=800;
// Lifetime cap for this isolated experiment; it does not reset after restart.
export const SPEECH_MAX_REQUESTS=3;
export function validateSpeechTest(body){
  const input=validateExport(body);
  const ssml=speechSsml(input.text,input.voice,input.speed);
  const conservative=Array.from(ssml).reduce((n,c)=>n+(/\p{Script=Han}/u.test(c)?2:1),0);
  if(input.chars>SPEECH_MAX_CHARS||input.chunks.length!==1||conservative>SPEECH_MAX_BILLABLE)throw new RequestError(400,'真实语音测试最多 200 字，且必须符合单次计费字符上限。');
  return input;
}
export function makeSpeechGenerator(config,{synthesize=synthesizeAzure}={}){
  if(!config?.enabled||config.mode!=='private-test'||!config.key)throw Error('Paid S0 test configuration required');
  return async function generateSpeech(filename,job){
    const input=validateSpeechTest({...job,rightsConfirmed:true});
    const audio=await synthesize({text:input.text,voice:input.voice,speed:input.speed,config,signal:AbortSignal.timeout(90_000)});
    // No retry, fallback or extra synthesis requests.
    if(!Buffer.isBuffer(audio)||!audio.length||audio.length>4*1024*1024)throw Error('Invalid speech file');
    await writeFile(filename,audio,{mode:0o600,flag:'wx'});
  };
}
