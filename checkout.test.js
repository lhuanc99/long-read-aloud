import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHECKOUT_TIERS, quoteChars, parsePreview } from './checkout.js';
import { EXPORT_TIERS } from './mp3-export.js';
test('preview uses the existing MP3 price tiers and boundary rules',()=>{
  assert.deepEqual(CHECKOUT_TIERS.map(({maxChars,cents})=>({maxChars,cents})), EXPORT_TIERS);
  for(const [chars,cents] of [[1,290],[3000,290],[3001,690],[10000,690],[10001,1490],[30000,1490]])assert.equal(quoteChars(chars).cents,cents);
  for(const chars of [0,-1,30001,'1.5','',null,'Infinity','0x1','1e3','<script>'])assert.equal(quoteChars(chars),null);
});
test('only allow bounded numeric summary and known voice/speed presets, no article text',()=>{
  assert.deepEqual(parsePreview('#source=article&chars=8612&voice=zh-CN-YunxiNeural&speed=1.2&text=private'),{source:'article',chars:'8612',voice:'zh-CN-YunxiNeural',speed:'1.2'});
  assert.deepEqual(parsePreview('#source=article&chars=0&voice=%3Cscript%3E&speed=5'),{source:'article',chars:'0',voice:'zh-CN-XiaoxiaoNeural',speed:'1.0'});
  assert.equal(parsePreview('').source,'sample');
});
test('preview exposes no live payment control, form, payment link, or outgoing request',()=>{
  const html=readFileSync(new URL('./checkout.html',import.meta.url),'utf8');
  const js=readFileSync(new URL('./checkout.js',import.meta.url),'utf8');
  assert.match(html,/订单预览 · 未开放收款/);
  assert.match(html,/<button[^>]*checkout-pay[^>]*disabled>支付宝付款（暂未开放）<\/button>/);
  assert.doesNotMatch(html,/<form\b|https?:\/\//i);
  assert.doesNotMatch(js,/\bfetch\s*\(|XMLHttpRequest|sendBeacon|localStorage|sessionStorage/);
});
