import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("./app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
const settle = () => new Promise(resolve => setImmediate(resolve));

// Execute the real front-end script against controllable browser media, clock,
// local storage and network doubles. No real TTS/analytics traffic is generated.
function reader({mode, engine = "edge", saved = new Map(), delayed = false, navigator = {doNotTrack: "1"}} = {}) {
  const requests = [], statistics = [], played = [], spoken = [], objectUrls = new Map(), pending = [];
  const elements = new Map();
  let now = 100000, serial = 0, activeUtterance = null;
  const intervals = new Map();
  function eventTarget(initial = {}) {
    const handlers = new Map();
    return Object.assign({
      value: "", textContent: "", style: {}, disabled: false,
      addEventListener(name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); },
      dispatch(name) { for (const fn of handlers.get(name) || []) fn({target: this}); },
      click() { if (!this.disabled) this.dispatch("click"); }
    }, initial);
  }
  for (const match of html.matchAll(/id="([^"]+)"/g)) elements.set(match[1], eventTarget());
  const get = id => { assert.ok(elements.has(id), `Missing element ${id}`); return elements.get(id); };
  const player = Object.assign(get("audioPlayer"), {
    paused: true, ended: false, readyState: 4, currentTime: 0, src: "", currentSrc: "", onended: null,
    pause() { this.paused = true; },
    removeAttribute(attr) { if (attr === "src") this.src = ""; },
    load() { this.currentSrc = ""; this.currentTime = 0; this.ended = false; },
    async play() {
      assert.ok(this.src && objectUrls.has(this.src), "cannot play missing/revoked media");
      const wasPaused = this.paused;
      this.paused = false;
      this.ended = false;
      this.currentSrc = this.src;
      if (wasPaused) this.dispatch("play");
      if (!this.paused) played.push(objectUrls.get(this.src));
    },
    finish() {
      this.paused = true; this.ended = true;
      this.onended?.();
    }
  });
  get("articleInput").value = "甲段。\n\n乙段。\n\n丙段。";
  get("durationInput").value = "1";
  get("engineInput").value = engine;
  get("voiceInput").value = "voice-A";
  get("speedInput").value = "1";
  const speechSynthesis = {
    speaking: false, paused: false,
    speak(utterance) { activeUtterance = utterance; this.speaking = true; spoken.push({input: utterance.text, speed: utterance.rate}); utterance.onstart?.(); },
    pause() { this.paused = true; }, resume() { this.paused = false; },
    cancel() { const utterance = activeUtterance; activeUtterance = null; this.speaking = false; this.paused = false; utterance?.onerror?.({error: "canceled"}); },
    finish() { const utterance = activeUtterance; activeUtterance = null; this.speaking = false; utterance?.onend?.(); }
  };
  const window = eventTarget({speechSynthesis});
  const document = eventTarget({visibilityState: "visible", getElementById: get});
  const sandbox = vm.createContext({window, document, navigator,
    localStorage: {getItem: k => saved.get(k) ?? null, setItem: (k,v) => saved.set(k,v), removeItem: k => saved.delete(k)},
    setInterval(fn) { const id = ++serial; intervals.set(id, fn); return id; }, clearInterval(id) { intervals.delete(id); },
    Date: class extends Date { static now() { return now; } }, performance: {now: () => now},
    URL: {createObjectURL(blob) { const url = `blob:mock-${++serial}`; objectUrls.set(url, blob); return url; }, revokeObjectURL(url) { objectUrls.delete(url); }},
    AbortController, SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    fetch: async (url, options) => {
      if (url === "/api/analytics") { statistics.push({body:JSON.parse(options.body),credentials:options.credentials,referrerPolicy:options.referrerPolicy}); return {ok:true}; }
      if (url !== "/api/speech") return {ok: true};
      const body = JSON.parse(options.body); requests.push(body);
      const response = {ok: true, blob: async () => body};
      if (!delayed) return response;
      return new Promise((resolve, reject) => {
        pending.push({finish: () => resolve(response), signal: options.signal});
        options.signal.addEventListener("abort", () => reject(new Error("aborted")), {once: true});
      });
    }
  });
  vm.runInContext(source, sandbox);
  if (mode) { get("playbackMode").value = mode; get("playbackMode").dispatch("change"); }
  return {get, player, requests, statistics, played, spoken, pending, saved, objectUrls,
    state: () => vm.runInContext("state", sandbox),
    start: async () => { get("startButton").click(); await settle(); },
    finish: async () => { if (engine === "browser") speechSynthesis.finish(); else player.finish(); await settle(); },
    toggle: async () => { get("pauseButton").click(); await settle(); },
    stop: async () => { get("stopButton").click(); await settle(); },
    advance: async (ms, tick = true) => { now += ms; if (tick) for (const fn of [...intervals.values()]) fn(); await settle(); },
    round: () => get("roundLabel").textContent
  };
}
const order = ["甲段。", "乙段。", "丙段。"];
for (const rounds of [1, 2, 3, 5, 10]) {
  test(`${rounds} complete article round(s), one TTS request per segment`, async () => {
    const r = reader({mode: String(rounds)});
    await r.start();
    for (let i = 0; i < rounds * order.length; i++) {
      assert.equal(r.round(), `第${Math.floor(i / 3) + 1}/${rounds}轮`);
      assert.equal(r.state().current, i % 3);
      assert.equal(r.state().running, true);
      await r.finish();
    }
    assert.equal(r.state().running, false);
    assert.deepEqual(r.played.map(x=>x.input), Array.from({length: rounds}, () => order).flat());
    assert.deepEqual(r.requests.map(x=>x.input), order);
    assert.equal(r.objectUrls.size, 0);
    assert.equal(r.get("playbackMode").disabled, false);
    assert.equal(r.get("statusPill").textContent, "朗读完成");
    assert.equal(r.get("elapsedLabel").textContent, "00:00", "early completion does not pretend the full timer elapsed");
  });
}
test("default, persisted and invalid play mode", () => {
  const r = reader(); assert.equal(r.get("playbackMode").value, "1");
  r.get("playbackMode").value = "5"; r.get("playbackMode").dispatch("change");
  assert.equal(reader({saved: r.saved}).get("playbackMode").value, "5");
  r.saved.set("reader-playback-mode", "invalid");
  assert.equal(reader({saved:r.saved}).get("playbackMode").value, "1");
});
test("infinite round stops on timer, continues exact position with new timer", async () => {
  const r = reader({mode:"infinite"});
  await r.start();
  for(let i=0;i<7;i++) await r.finish();
  assert.equal(r.round(), "第3/∞轮");
  assert.equal(r.state().current, 1);
  const src = r.player.src; r.player.currentTime = 5;
  await r.advance(60000);
  assert.equal(r.state().timerPaused, true); assert.equal(r.player.paused, true);
  assert.equal(r.player.currentTime, 5); assert.equal(r.player.src, src);
  assert.equal(r.get("pauseButton").textContent, "继续");
  await r.advance(100000); assert.equal(r.state().current, 1);
  await r.toggle(); assert.equal(r.player.paused, false); assert.equal(r.player.currentTime, 5);
  assert.equal(r.state().timerPaused, false);
  await r.finish(); assert.equal(r.state().current, 2);
  assert.equal(r.requests.length, 3);
  await r.stop(); assert.equal(r.state().running, false); assert.equal(r.objectUrls.size, 0);
});
test("deadline at article boundary does not advance round before explicit continue", async () => {
  const r = reader({mode:"3"}); await r.start(); await r.finish(); await r.finish();
  await r.advance(60000, false); await r.finish();
  assert.equal(r.round(), "第1/3轮"); assert.equal(r.state().pendingIndex, 3); assert.equal(r.requests.length, 3);
  await r.toggle(); assert.equal(r.round(), "第2/3轮"); assert.equal(r.state().current, 0);
  await r.stop();
});
test("pause and continue during pending TTS do not issue duplicate requests", async () => {
  const r = reader({mode:"2", delayed:true}); await r.start();
  assert.equal(r.requests.length, 1); await r.toggle(); await r.toggle();
  assert.equal(r.requests.length, 1); assert.equal(r.played.length, 0);
  r.pending[0].finish(); await settle(); assert.equal(r.played.length, 1);
  await r.finish(); assert.equal(r.requests.length, 2);
  await r.advance(60000); r.pending[1].finish(); await settle();
  assert.equal(r.player.paused, true); assert.equal(r.state().current, 1);
  assert.equal(r.played.length, 1); await r.toggle(); assert.equal(r.played.length, 2);
  assert.equal(r.requests.length, 2); await r.stop();
});
test("manual stop invalidates pending requests and old ended callbacks", async () => {
  const r = reader({mode:"infinite", delayed:true}); await r.start();
  await r.stop(); assert.equal(r.pending[0].signal.aborted, true);
  r.pending[0].finish(); await settle(); assert.equal(r.played.length, 0);
  await r.start(); r.pending[1].finish(); await settle();
  const staleEnd = r.player.onended;
  await r.stop(); staleEnd(); await settle();
  assert.equal(r.requests.length, 2); assert.equal(r.state().running, false);
  assert.equal(r.objectUrls.size, 0);
});
test("changing speed/voice invalidates only incompatible generated audio", async () => {
  const r = reader({mode:"3"}); await r.start();
  r.get("speedInput").value = "1.5"; r.get("speedInput").dispatch("input");
  await r.finish(); await r.finish();
  assert.equal(r.requests[0].speed, "1"); assert.equal(r.requests[1].speed, "1.5");
  await r.finish(); assert.equal(r.requests.length, 4); assert.equal(r.requests[3].input, order[0]);
  await r.finish(); await r.finish(); assert.equal(r.requests.length, 4);
  r.get("voiceInput").value = "voice-B";
  await r.finish(); assert.equal(r.requests.length, 5); assert.equal(r.requests[4].voice,"voice-B");
  await r.finish(); await r.finish(); await r.finish(); assert.equal(r.requests.length, 7);
});
test("new article does not reuse old audio; single play resumes saved progress", async () => {
  const r = reader(); await r.start(); await r.finish(); await r.stop();
  await r.start(); assert.equal(r.state().current,1); assert.equal(r.requests.length,2);
  await r.stop(); r.get("articleInput").value = "另一篇文章。"; r.get("articleInput").dispatch("input");
  await r.start(); assert.equal(r.requests.at(-1).input,"另一篇文章。");
  await r.finish(); assert.equal(r.state().current,0);
});
test("loop starts at first paragraph even when a previous single play had saved progress", async () => {
  const r = reader(); await r.start(); await r.finish(); await r.stop();
  r.get("playbackMode").value = "2"; r.get("playbackMode").dispatch("change");
  await r.start(); assert.equal(r.state().current,0); assert.equal(r.round(),"第1/2轮");
  await r.stop();
});
test("browser speech synthesis repeats full article, no network TTS requests", async () => {
  const r = reader({mode:"2", engine:"browser"}); await r.start();
  await r.toggle(); assert.equal(r.state().paused,true); await r.toggle();
  for(let i=0;i<6;i++) await r.finish();
  assert.deepEqual(r.spoken.map(x=>x.input),[...order,...order]);
  assert.equal(r.requests.length,0); assert.equal(r.state().running,false);
});
test("browser synthesis timed pause at boundary and manual end prevent queued speech", async () => {
  const r = reader({mode:"infinite",engine:"browser"}); await r.start();
  await r.advance(60000, false); await r.finish();
  assert.equal(r.state().timerPaused,true); assert.equal(r.spoken.length,1);
  await r.toggle(); assert.equal(r.spoken.length,2); assert.equal(r.state().current,1);
  await r.stop(); assert.equal(r.spoken.length,2); assert.equal(r.state().running,false);
});

test("manual pause and resume within an Edge segment keep source and position", async () => {
  const r = reader({mode:"2"}); await r.start();
  const source = r.player.src; r.player.currentTime = 7;
  await r.toggle(); assert.equal(r.player.paused,true); assert.equal(r.state().current,0);
  await r.toggle(); assert.equal(r.player.paused,false); assert.equal(r.player.src,source);
  assert.equal(r.player.currentTime,7); assert.equal(r.requests.length,1);
  await r.finish(); assert.equal(r.state().current,1); await r.stop();
});

test("new browser automatically counts only anonymous page-level usage", async () => {
  const r = reader({navigator:{},mode:"2"});
  assert.equal(r.get("pageCountOptIn").checked,true);
  assert.equal(r.get("activityOptIn").checked,true);
  assert.equal(r.get("analyticsOptIn").checked,false);
  await r.start(); await r.finish(); await r.finish(); await r.finish();
  r.get("downloadPricing").click();r.get("downloadPricing").click();
  await r.stop();await r.start();await r.stop();
  const events=r.statistics.map(x=>x.body);
  assert.deepEqual(events.map(x=>x.event).sort(),["activity_view","download_page","page_view","read_page","speech_ready_page"]);
  for(const record of r.statistics){ assert.deepEqual(Object.keys(record.body),["event"]);assert.equal(record.credentials,"omit");assert.equal(record.referrerPolicy,"no-referrer"); }
  const again=reader({saved:r.saved,navigator:{}});
  assert.equal(again.get("activityOptIn").checked,true,"default preference persists after using reader");
});
test("prior choices are respected; no automatic expansion of old scopes", async () => {
  const prior=reader({navigator:{},saved:new Map([["reader-page-count","yes"]])});
  assert.equal(prior.get("pageCountOptIn").checked,true);
  assert.equal(prior.get("activityOptIn").checked,false);
  await prior.start();prior.get("downloadPricing").click();await prior.stop();
  assert.deepEqual(prior.statistics.map(x=>x.body.event),["page_view"]);
  prior.get("activityOptIn").checked=true;prior.get("activityOptIn").dispatch("change");
  await prior.start();prior.get("downloadPricing").click();await prior.stop();
  assert.ok(prior.statistics.some(x=>x.body.event==="download_page"));
  const refused=reader({navigator:{},saved:new Map([["reader-statistics","no"]])});
  await refused.start();refused.get("downloadPricing").click();
  assert.equal(refused.statistics.length,0);
});
test("browser privacy signals block all tracking even with saved opt-ins", async () => {
  for(const navigator of [{globalPrivacyControl:true},{doNotTrack:"1"}]){
    const r=reader({navigator,saved:new Map([["reader-page-count","yes"],["reader-activity-count-v1","yes"],["reader-statistics","yes"]])});
    await r.start();r.get("downloadPricing").click();await r.advance(1000);
    assert.equal(r.statistics.length,0);assert.equal(r.get("activityOptIn").disabled,true);
    assert.equal(r.get("privacySignalMessage").hidden,false);
  }
});
test("opting out stops new events; private choice survives reload", async () => {
  const r=reader({navigator:{}});
  r.get("pageCountOptIn").checked=false;r.get("pageCountOptIn").dispatch("change");
  const count=r.statistics.length;
  await r.start();r.get("downloadPricing").click();await r.stop();
  assert.equal(r.statistics.length,count);
  const next=reader({navigator:{},saved:r.saved});assert.equal(next.get("pageCountOptIn").checked,false);assert.equal(next.get("activityOptIn").checked,false);
  assert.equal(next.statistics.length,0);
});


test("checkout preview link includes only derived count and voice/rate presets",()=>{
  const r=reader();
  r.get("articleInput").value="  私密文章😀  ";
  r.get("voiceInput").value="zh-CN-XiaoxiaoNeural";
  r.get("speedInput").value="1.2";
  r.get("downloadPricing").click();
  const href=r.get("downloadPricing").href;
  assert.equal(href,"/checkout.html#source=article&chars=5&voice=zh-CN-XiaoxiaoNeural&speed=1.2");
  assert.ok(!href.includes("私密文章"));
});
