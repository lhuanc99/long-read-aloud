import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { RequestError } from './safety.js';

export const EXPORT_TIERS = Object.freeze([
  { maxChars: 3000, cents: 290 }, { maxChars: 10000, cents: 690 }, { maxChars: 30000, cents: 1490 }
]);
const MAX_CHARS = EXPORT_TIERS.at(-1).maxChars;
const VOICES = new Set(['zh-CN-XiaoxiaoNeural','zh-CN-YunxiNeural','zh-CN-XiaoyiNeural','zh-CN-YunjianNeural','zh-CN-YunyangNeural','en-US-AriaNeural','en-US-JennyNeural','en-US-GuyNeural']);
const MAX_SEGMENT_BYTES = 4 * 1024 * 1024;
const MAX_EXPORT_BYTES = 128 * 1024 * 1024;
const JOB_TTL = 60 * 60 * 1000;
const MAX_JOBS = 4;
const DAILY_TEST_CHARS = 60000;
export const MP3_MIME = 'audio/mpeg';

// Keep the download text independent of listening duration and saved position.
// At slow speech rates use bounded chunks so a provider request stays well below
// the real-time synthesis duration limit. Splitting is lossless (including punctuation).
export function splitExportText(text, limit = 600) {
  const characters = Array.from(text);
  const result = [];
  for (let i = 0; i < characters.length;) {
    let end = Math.min(i + limit, characters.length);
    if (end < characters.length) {
      for (let j = end - 1; j >= i + Math.floor(limit / 2); j--) {
        if (/[\n。！？!?；;，,\s]/u.test(characters[j])) { end = j + 1; break; }
      }
    }
    result.push(characters.slice(i, end).join(''));
    i = end;
  }
  return result;
}

export function validateExport(body) {
  if (typeof body.text !== 'string' || body.text.length > MAX_CHARS * 2) throw new RequestError(413, '文章超过导出上限（30,000 字）。');
  const text = body.text.trim();
  const chars = Array.from(text).length;
  if (!chars) throw new RequestError(400, '请先放入文章。');
  if (chars > MAX_CHARS) throw new RequestError(413, '文章超过导出上限（30,000 字）。');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/u.test(text)) throw new RequestError(400, '文章包含不支持的控制字符，请删除后重试。');
  if (!VOICES.has(body.voice)) throw new RequestError(400, '请选择受支持的声音。');
  const speed = Number(body.speed);
  if (!Number.isFinite(speed) || speed < 0.5 || speed > 2 || Math.abs(speed * 10 - Math.round(speed * 10)) > 1e-6) throw new RequestError(400, '语速设置无效。');
  if (body.rightsConfirmed !== true) throw new RequestError(400, '请确认你有权将这篇文章合成为音频。');
  const chunks = splitExportText(text);
  return { text, chars, voice: body.voice, speed, chunks, priceCents: EXPORT_TIERS.find(t => chars <= t.maxChars).cents };
}

export function readExportConfig(env, host = env.HOST || '0.0.0.0') {
  const token = env.MP3_EXPORT_TEST_TOKEN || '';
  const strong = typeof token === 'string' && token.length >= 32 && !/\s/.test(token);
  const local = ['127.0.0.1', '::1'].includes(host) && !env.RENDER && env.NODE_ENV !== 'production';
  // Explicit, isolated local F0 testing. No automatic paid fallback.
  if (env.MP3_EXPORT_MODE === 'local-free-test') {
    const key = env.AZURE_SPEECH_FREE_KEY || '';
    const region = env.AZURE_SPEECH_FREE_REGION || '';
    const enabled = local && strong && !!key && key !== env.AZURE_SPEECH_KEY && /^[a-z0-9]{2,32}$/.test(region);
    return { enabled, mode: 'local-free-test', token, key: enabled ? key : '', region, ffmpeg: env.FFMPEG_PATH || 'ffmpeg' };
  }
  // Explicit paid-tier private testing only; no public or automatic fallback.
  const key = env.AZURE_SPEECH_KEY || '';
  const region = env.AZURE_SPEECH_REGION || '';
  const enabled = !env.RENDER && env.NODE_ENV !== 'production' && env.MP3_EXPORT_MODE === 'private-test' && env.AZURE_SPEECH_PAID_TIER_CONFIRMED === 'yes' &&
    strong && !!key && key !== env.AZURE_SPEECH_FREE_KEY && /^[a-z0-9]{2,32}$/.test(region);
  return { enabled, mode: 'private-test', token, key: enabled ? key : '', region, ffmpeg: env.FFMPEG_PATH || 'ffmpeg' };
}

function escapeXml(value) {
  return value.replace(/[&<>"']/g, char => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;' })[char]);
}
export function speechSsml(text, voice, speed) {
  const language = voice.split('-').slice(0, 2).join('-');
  const percentage = Math.round((speed - 1) * 100);
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${language}"><voice name="${voice}"><prosody rate="${percentage >= 0 ? '+' : ''}${percentage}%">${escapeXml(text)}</prosody></voice></speak>`;
}

export async function synthesizeAzure({ text, voice, speed, config, signal, fetchImpl = fetch }) {
  let response;
  try {
    response = await fetchImpl(`https://${config.region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
      headers: { 'Ocp-Apim-Subscription-Key': config.key, 'Content-Type': 'application/ssml+xml',
        'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3', 'User-Agent': 'LongReadAloud/MP3' },
      body: speechSsml(text, voice, speed)
    });
    if (!response.ok) throw new Error('upstream unavailable');
    if (!/^audio\/(mpeg|mp3)(?:;|$)/i.test(response.headers.get('content-type') || '') || !response.body) throw new Error('invalid audio response');
    const reader = response.body.getReader();
    const chunks = []; let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_SEGMENT_BYTES) { await reader.cancel(); throw new Error('segment too large'); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    if (!size) throw new Error('empty audio');
    return Buffer.concat(chunks, size);
  } catch {
    // Never surface upstream response bodies (may contain sensitive details).
    throw new RequestError(502, '商业语音生成暂时失败，请稍后重试。');
  }
}

// Each provider response uses the same codec/bitrate. Remux instead of naively
// concatenating MP3 byte arrays, to produce a single valid seekable file.
export async function mergeMp3(directory, names, config, signal) {
  await fs.writeFile(path.join(directory, 'segments.txt'), names.map(name => `file '${name}'`).join('\n') + '\n', { mode: 0o600 });
  await new Promise((resolve, reject) => {
    const child = spawn(config.ffmpeg, ['-nostdin','-hide_banner','-loglevel','error','-f','concat','-safe','1','-i','segments.txt','-map','0:a:0','-c:a','copy','-id3v2_version','3','-write_xing','1','-y','complete.mp3'], { cwd: directory, stdio: 'ignore', signal, timeout: 120000 });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('MP3 merge failed')));
  });
  const output = path.join(directory, 'complete.mp3');
  const stats = await fs.stat(output);
  if (!stats.size || stats.size > MAX_EXPORT_BYTES) throw new Error('invalid MP3 size');
  return { output, bytes: stats.size };
}

export function createMp3Manager(config, { synthesize = synthesizeAzure, merge = mergeMp3, now = Date.now, ttl = JOB_TTL } = {}) {
  const jobs = new Map();
  let active = false, dailyDate = '', dailyChars = 0;
  function publicConfig() { return { enabled: config.enabled, mode: config.enabled ? (config.mode || 'private-test') : 'preview', maxChars: MAX_CHARS, tiers: config.enabled ? EXPORT_TIERS : [] }; }
  function authorize(header) {
    if (!config.enabled) throw new RequestError(503, 'MP3 下载尚未开放。');
    const expected = Buffer.from('Bearer ' + config.token);
    const supplied = Buffer.from(typeof header === 'string' ? header : '');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw new RequestError(401, '测试口令不正确。');
  }
  function view(job) { return { id: job.id, status: job.status, total: job.total, current: job.current, chars: job.chars, priceCents: job.priceCents, bytes: job.bytes || 0, error: job.error || '', expiresAt: job.expiresAt || null }; }
  async function prune() {
    const expired = [...jobs.values()].filter(j => j.expiresAt && j.expiresAt <= now());
    for (const job of expired) { jobs.delete(job.id); if (job.directory) await fs.rm(job.directory, { recursive: true, force: true }).catch(()=>{}); }
  }
  const cleaner = setInterval(() => { void prune(); }, 60000); cleaner.unref?.();
  function find(id) {
    const job = jobs.get(id);
    if (!job || (job.expiresAt && job.expiresAt <= now())) throw new RequestError(404, '导出任务不存在或已过期。');
    return job;
  }
  async function start(body, authorization) {
    authorize(authorization);
    await prune();
    const input = validateExport(body);
    const fingerprint = createHash('sha256').update(JSON.stringify([input.text, input.voice, input.speed])).digest('hex');
    const cached = [...jobs.values()].find(job => job.fingerprint === fingerprint && job.status !== 'failed');
    if (cached) return view(cached);
    if (active) throw new RequestError(429, '已有 MP3 正在生成，请等待完成。');
    if (jobs.size >= MAX_JOBS) throw new RequestError(429, '测试文件数量已达上限，请稍后再试。');
    const date = new Date(now()).toISOString().slice(0,10);
    if (date !== dailyDate) { dailyDate = date; dailyChars = 0; }
    if (dailyChars + input.chars > DAILY_TEST_CHARS) throw new RequestError(429, '今日测试额度已用完。');
    // Reserve the budget and task synchronously before starting any paid upstream calls.
    dailyChars += input.chars; active = true;
    const job = { id: randomUUID(), fingerprint, status: 'generating', total: input.chunks.length, current: 0, chars: input.chars, priceCents: input.priceCents, directory: null };
    jobs.set(job.id, job);
    void run(job, input);
    return view(job);
  }
  async function run(job, input) {
    const signal = AbortSignal.timeout(20 * 60 * 1000);
    try {
      job.directory = await fs.mkdtemp(path.join(os.tmpdir(), 'reader-mp3-'));
      let size = 0; const names = [];
      for (let i = 0; i < input.chunks.length; i++) {
        const audio = await synthesize({ text: input.chunks[i], voice: input.voice, speed: input.speed, config, signal });
        if (!Buffer.isBuffer(audio) || !audio.length || audio.length > MAX_SEGMENT_BYTES) throw new Error('invalid segment');
        size += audio.length;
        if (size > MAX_EXPORT_BYTES) throw new Error('export too large');
        const name = `seg-${String(i + 1).padStart(4, '0')}.mp3`;
        await fs.writeFile(path.join(job.directory, name), audio, { mode: 0o600 });
        names.push(name); job.current = i + 1;
      }
      job.status = 'merging';
      const result = await merge(job.directory, names, config, signal);
      job.output = result.output; job.bytes = result.bytes;
      // Keep only the complete file for further downloads within the test window.
      await Promise.all([...names, 'segments.txt'].map(name => fs.rm(path.join(job.directory, name), { force: true })));
      job.status = 'ready';
    } catch (error) {
      job.status = 'failed';
      job.error = error instanceof RequestError ? error.message : 'MP3 文件生成失败，请稍后重试。';
      if (job.directory) await fs.rm(job.directory, { recursive: true, force: true }).catch(()=>{});
      job.directory = null;
    } finally { job.expiresAt = now() + ttl; active = false; }
  }
  function status(id, authorization) { authorize(authorization); return view(find(id)); }
  function download(id, authorization) {
    authorize(authorization); const job = find(id);
    if (job.status !== 'ready') throw new RequestError(409, 'MP3 尚未生成完成。');
    return { path: job.output, bytes: job.bytes };
  }
  async function dispose() { clearInterval(cleaner); for (const job of jobs.values()) if (job.directory) await fs.rm(job.directory, { recursive:true, force:true }).catch(()=>{}); jobs.clear(); }
  return { publicConfig, start, status, download, prune, dispose };
}
