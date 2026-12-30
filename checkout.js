// Preview only. No order creation, payment, speech generation, or outbound requests.
export const CHECKOUT_TIERS = Object.freeze([
  Object.freeze({maxChars:3000,cents:290,label:'3,000 字以内'}),
  Object.freeze({maxChars:10000,cents:690,label:'3,001–10,000 字'}),
  Object.freeze({maxChars:30000,cents:1490,label:'10,001–30,000 字'})
]);
export const VOICES = Object.freeze(['zh-CN-XiaoxiaoNeural','zh-CN-YunxiNeural','zh-CN-XiaoyiNeural','zh-CN-YunjianNeural','zh-CN-YunyangNeural','en-US-AriaNeural','en-US-JennyNeural','en-US-GuyNeural']);
export function quoteChars(value) {
  const raw=String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) return null;
  const n=Number(raw);
  if (!Number.isSafeInteger(n) || n<1) return null;
  return CHECKOUT_TIERS.find(tier=>n<=tier.maxChars) ?? null;
}
export function parsePreview(fragment='') {
  const params=new URLSearchParams(fragment.replace(/^#/,''));
  const article=params.get('source')==='article';
  const chars=article?(params.get('chars')||''):params.get('chars')||'3000';
  const safeChars=/^\d{1,12}$/.test(chars)?chars:'';
  const voice=params.get('voice');
  const speed=Number(params.get('speed'));
  const validSpeed=Number.isFinite(speed)&&speed>=0.5&&speed<=2&&Math.abs(speed*10-Math.round(speed*10))<1e-6;
  return {source:article?'article':'sample',chars:safeChars,voice:VOICES.includes(voice)?voice:VOICES[0],speed:validSpeed?speed.toFixed(1):'1.0'};
}
function initialize() {
  const $=id=>document.getElementById(id);
  const model=parsePreview(location.hash);
  $('quoteChars').value=model.chars;
  $('quoteVoice').value=model.voice;
  $('quoteSpeed').value=model.speed;
  const format=cents=>'¥'+(cents/100).toFixed(2);
  function render(source) {
    const raw=$('quoteChars').value;
    const tier=quoteChars(raw);
    $('quoteTier').textContent=tier?.label||'—';
    $('quoteSubtotal').textContent=tier?format(tier.cents):'—';
    $('quoteAmount').textContent=tier?format(tier.cents):'—';
    $('quoteOrigin').textContent=source==='article'?'来自朗读器的字数与语音设置，仅在浏览器内用于试算，未提交原文。':'示例／手动试算，不代表已创建真实订单。';
    const speed=Number($('quoteSpeed').value);
    const validSpeed=Number.isFinite(speed)&&speed>=0.5&&speed<=2&&Math.abs(speed*10-Math.round(speed*10))<1e-6;
    $('quoteError').textContent=!tier?(Number(raw)>30000?'超过 30,000 字，暂不接受此文章的下载订单。':'请输入 1–30,000 之间的整数。'):!validSpeed?'语速请选择 0.5–2.0 倍、以 0.1 为步长。':'';
  }
  $('quoteChars').addEventListener('input',()=>render('sample'));
  $('quoteVoice').addEventListener('change',()=>render('sample'));
  $('quoteSpeed').addEventListener('input',()=>render('sample'));
  render(model.source);
}
if(typeof document!=='undefined') initialize();
