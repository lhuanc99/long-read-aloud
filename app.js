const $ = (id) => document.getElementById(id);

const state = {
  chunks: [],
  current: 0,
  running: false,
  paused: false,
  sessionStartedAt: 0,
  sessionEndsAt: 0,
  timer: null,
  articleKey: "",
  activeObjectUrl: null,
  generation: 0,
  speechAbort: null,
  audioCache: new Map(),
  round: 0,
  roundLimit: 1,
  pendingIndex: null,
  timerPaused: false
};

const demoText = `阅读是一种主动探索。每天留出一小段时间，把注意力放在自己感兴趣的问题上，也是一种积累知识的方法。\n\n你可以在散步、通勤或休息时听一篇文章，随时暂停，再继续听。\n\n这段示例文字用于测试分段、进度和连续朗读功能。你可以替换成自己的文章。`;

function getPreference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function setPreference(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
const playbackModes = new Set(["1", "2", "3", "5", "10", "infinite"]);
const savedPlaybackMode = getPreference("reader-playback-mode");
$("playbackMode").value = playbackModes.has(savedPlaybackMode) ? savedPlaybackMode : "1";
$("playbackMode").addEventListener("change", () => {
  setPreference("reader-playback-mode", $("playbackMode").value);
  state.round = 0;
  renderRound();
});
function renderRound() {
  $("roundLabel").textContent = state.round
    ? `第${state.round}/${state.roundLimit === Infinity ? "∞" : state.roundLimit}轮`
    : "";
}
// Count anonymous events, never persistent visitor IDs. Do not silently expand
// a previously saved preference to cover new kinds of usage.
const pagePreference = getPreference("reader-page-count");
const detailPreference = getPreference("reader-statistics");
const activityKey = "reader-activity-count-v1";
const activityPreference = getPreference(activityKey);
const privacySignal = navigator.globalPrivacyControl === true || ["1", "yes"].includes(navigator.doNotTrack) || window.doNotTrack === "1";
const knownReader = [pagePreference, detailPreference, getPreference("reader-statistics-day"),
  savedPlaybackMode, getPreference("reader-progress-v2")].some(value => value !== null);
const pageCount = {
  enabled: !privacySignal && (pagePreference === "yes" || (pagePreference !== "no" && detailPreference !== "no")),
  sent: false, pending: false
};
const activity = {
  enabled: Boolean($("activityOptIn")) && !privacySignal && pageCount.enabled && (activityPreference === "yes" ||
    activityPreference === "default" || (activityPreference === null && !knownReader)),
  sent: new Set()
};
// Remember only the setting (not a visitor identifier). A returning browser
// with earlier settings remains page-count-only until it chooses the new scope.
if (activityPreference === null && activity.enabled) setPreference(activityKey, "default");
function postStatistic(body) {
  if (privacySignal) return Promise.resolve(false);
  return fetch("/api/analytics", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), credentials: "omit", referrerPolicy: "no-referrer", keepalive: true
  }).then(res => res.ok, () => false);
}
function recordActivity(event) {
  if (!activity.enabled || !pageCount.enabled || document.prerendering) return;
  if (!activity.sent.has("activity_view")) {
    if (document.visibilityState === "hidden") return;
    activity.sent.add("activity_view");
    void postStatistic({ event: "activity_view" });
  }
  if (activity.sent.has(event)) return;
  activity.sent.add(event);
  void postStatistic({ event });
}
async function recordPageView() {
  if (!pageCount.enabled || document.visibilityState === "hidden" || document.prerendering) return;
  recordActivity("activity_view");
  if (pageCount.sent || pageCount.pending) return;
  pageCount.pending = true;
  try { pageCount.sent = await postStatistic({ event: "page_view" }); }
  finally { pageCount.pending = false; }
}
function syncBasicChoices() {
  $("pageCountOptIn").checked = pageCount.enabled;
  $("pageCountOptIn").disabled = privacySignal;
  const checkbox = $("activityOptIn");
  if (checkbox) { checkbox.checked = activity.enabled; checkbox.disabled = privacySignal || !pageCount.enabled; }
}
syncBasicChoices();
$("pageCountOptIn").addEventListener("change", event => {
  if (privacySignal) return;
  pageCount.enabled = event.target.checked;
  setPreference("reader-page-count", pageCount.enabled ? "yes" : "no");
  if (!pageCount.enabled) { activity.enabled = false; setPreference(activityKey, "no"); }
  syncBasicChoices();
  if (pageCount.enabled) void recordPageView();
});
$("activityOptIn")?.addEventListener("change", event => {
  if (privacySignal || !pageCount.enabled) return;
  activity.enabled = event.target.checked;
  setPreference(activityKey, activity.enabled ? "yes" : "no");
  syncBasicChoices();
  if (activity.enabled) void recordPageView();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) void recordPageView(); });
document.addEventListener("prerenderingchange", () => { void recordPageView(); });
void recordPageView();

const analytics = { enabled: !privacySignal && detailPreference === "yes", visitPending: false, visitDay: "", started: false, seconds: 0, last: null };
function sendStatistic(body) {
  return analytics.enabled ? postStatistic(body) : Promise.resolve(false);
}
async function recordVisit() {
  const day = new Date().toISOString().slice(0, 10);
  const previous = getPreference("reader-statistics-day");
  if (!analytics.enabled || analytics.visitPending || analytics.visitDay === day || previous === day) return;
  analytics.visitPending = true;
  if (await sendStatistic({ event: "visit", returning: Boolean(previous && previous !== day) })) {
    analytics.visitDay = day;
    if (analytics.enabled) setPreference("reader-statistics-day", day);
  }
  analytics.visitPending = false;
}
function recordStart() {
  if (!state.running || state.paused) return;
  recordActivity("read_page");
  if (!analytics.enabled || analytics.started) return;
  analytics.started = true;
  void recordVisit();
  void sendStatistic({ event: "read_start" });
}
$("downloadPricing")?.addEventListener("click", () => {
  // Send only the character count and selected preset to a same-origin preview.
  // A URL fragment stays in the browser; never include article text or URLs.
  const chars = Array.from($("articleInput").value.trim()).length;
  $("downloadPricing").href = "/checkout.html#source=article&chars=" + chars +
    "&voice=" + encodeURIComponent($("voiceInput").value) +
    "&speed=" + encodeURIComponent($("speedInput").value);
  recordActivity("download_page");
  void sendStatistic({ event: "download_interest" });
});
function flushListening() {
  if (!analytics.enabled) return;
  while (analytics.seconds >= 1) {
    const seconds = Math.min(60, Math.floor(analytics.seconds));
    analytics.seconds -= seconds;
    void sendStatistic({ event: "listen", seconds });
  }
}
function sampleListening() {
  const player = $("audioPlayer");
  const browser = $("engineInput").value === "browser";
  const now = performance.now();
  const playing = state.running && !state.paused && (browser
    ? Boolean(window.speechSynthesis?.speaking && !window.speechSynthesis.paused)
    : !player.paused && !player.ended && player.readyState >= 2);
  const current = { playing, browser, now, time: player.currentTime, src: player.currentSrc };
  const previous = analytics.last;
  analytics.last = current;
  if (!playing) return;
  recordStart();
  if (!analytics.enabled) return;
  if (previous?.playing && previous.browser === browser) {
    const elapsed = (now - previous.now) / 1000;
    if (browser) analytics.seconds += Math.min(elapsed, 3);
    else if (previous.src === current.src) analytics.seconds += Math.min(elapsed, Math.max(0, current.time - previous.time), 60);
  }
  if (analytics.seconds >= 30) flushListening();
}
$("analyticsOptIn").checked = analytics.enabled;
$("analyticsOptIn").disabled = privacySignal;
if ($("privacySignalMessage")) $("privacySignalMessage").hidden = !privacySignal;
$("analyticsOptIn").addEventListener("change", event => {
  if (privacySignal) return;
  analytics.enabled = event.target.checked;
  setPreference("reader-statistics", analytics.enabled ? "yes" : "no");
  analytics.last = null; analytics.seconds = 0;
  if (analytics.enabled) { void recordVisit(); sampleListening(); }
  else { try { localStorage.removeItem("reader-statistics-day"); } catch {} analytics.visitDay = ""; }
});
setInterval(sampleListening, 1000);
window.addEventListener("pagehide", () => { sampleListening(); flushListening(); });
document.addEventListener("visibilitychange", () => { if (document.hidden) { sampleListening(); flushListening(); } });
void recordVisit();

function setStatus(text) { $("statusPill").textContent = text; }

function cleanText(text) {
  return text.replace(/\r/g, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
}

function splitArticle(text, maxChars = 1500) {
  const paragraphs = cleanText(text).split(/\n{2,}/).map((item) => item.trim()).filter(Boolean);
  const chunks = [];
  for (const paragraph of paragraphs) {
    if (paragraph.length <= maxChars) {
      chunks.push(paragraph);
      continue;
    }
    const sentences = paragraph.match(/[^。！？!?；;，,]+[。！？!?；;，,]?/g) || [paragraph];
    let buffer = "";
    for (const sentence of sentences) {
      if ((buffer + sentence).length > maxChars && buffer) {
        chunks.push(buffer.trim());
        buffer = "";
      }
      buffer += sentence;
    }
    if (buffer.trim()) chunks.push(buffer.trim());
  }
  return chunks.flatMap(chunk => {
    const parts = [];
    let rest = chunk;
    while (rest.length > maxChars) {
      let cut = rest.lastIndexOf(" ", maxChars);
      if (cut < maxChars / 2) cut = maxChars;
      if (/[\uD800-\uDBFF]/.test(rest[cut - 1])) cut--;
      parts.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) parts.push(rest);
    return parts;
  });
}

function updateStats() {
  const text = $("articleInput").value.trim();
  const chars = text.length;
  $("articleStats").textContent = chars ? `${chars.toLocaleString()} 字` : "还没有文章";
}

function renderOutline() {
  $("chunkStats").textContent = state.chunks.length ? `共 ${state.chunks.length} 段` : "尚未切分";
  $("outline").innerHTML = state.chunks.map((chunk, index) => `
    <div class="outline-item ${index === state.current ? "active" : ""}" data-index="${index}">
      <span class="outline-number">${index + 1}</span>
      <span>${escapeHtml(chunk.slice(0, 90))}${chunk.length > 90 ? "……" : ""}</span>
    </div>`).join("");
}

function escapeHtml(value) {
  return value.replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));
}

function prepare() {
  stopReading(false);
  const text = cleanText($("articleInput").value);
  if (!text) {
    setStatus("请先放入文章");
    return;
  }
  state.chunks = splitArticle(text);
  state.round = 0;
  renderRound();
  // Keep a local-only fingerprint to avoid using another article's progress.
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  const articleKey = text.length + ":" + (hash >>> 0).toString(16);
  if (state.articleKey !== articleKey) state.audioCache.clear();
  state.articleKey = articleKey;
  state.current = 0;
  try {
    const progress = JSON.parse(getPreference("reader-progress-v2") || "null");
    if (progress?.article === state.articleKey && Number.isInteger(progress.index) && progress.index >= 0) state.current = progress.index;
  } catch {}
  if (state.current >= state.chunks.length) state.current = 0;
  renderOutline();
  $("nowReading").textContent = `已准备 ${state.chunks.length} 段文字`;
  $("targetLabel").textContent = `/ ${formatTime(Number($("durationInput").value) * 60)}`;
  setStatus("文章已准备");
}

function formatTime(seconds) {
  const mins = Math.floor(seconds / 60).toString().padStart(2, "0");
  const secs = Math.floor(seconds % 60).toString().padStart(2, "0");
  return `${mins}:${secs}`;
}

function updateProgress(elapsed = 0) {
  const target = Number($("durationInput").value) * 60;
  const percent = Math.min(100, Math.round((elapsed / target) * 100));
  $("progressPercent").textContent = `${percent}%`;
  $("progressRing").style.background = `conic-gradient(var(--purple) ${percent * 3.6}deg, #ececf5 0deg)`;
  $("elapsedLabel").textContent = formatTime(elapsed);
}

function updateClock() {
  if (!state.running || state.timerPaused) return;
  const now = Date.now();
  const elapsed = Math.floor((Math.min(now, state.sessionEndsAt) - state.sessionStartedAt) / 1000);
  updateProgress(elapsed);
  if (now >= state.sessionEndsAt) pauseReading(true);
}

function saveProgress() {
  setPreference("reader-progress-v2", JSON.stringify({article: state.articleKey, index: state.current}));
}

function browserSpeak(chunk, index, generation) {
  return new Promise((resolve, reject) => {
    if (!("speechSynthesis" in window)) return reject(new Error("当前浏览器不支持本地语音。"));
    const utterance = new SpeechSynthesisUtterance(chunk);
    utterance.lang = /[\u4e00-\u9fff]/.test(chunk) ? "zh-CN" : "en-US";
    utterance.rate = Number($("speedInput").value);
    utterance.onend = resolve;
    utterance.onerror = (event) => reject(new Error(event.error || "浏览器语音播放失败"));
    utterance.onstart = () => {
      if (state.running && generation === state.generation) {
        updateCurrent(index);
        updateClock();
        if (state.paused) window.speechSynthesis.pause();
        else recordStart();
      }
    };
    if (window.speechSynthesis.paused && !state.paused) window.speechSynthesis.resume();
    window.speechSynthesis.speak(utterance);
  });
}

async function fetchEdgeAudio(chunk, voice, speed, signal) {
  const response = await fetch("/api/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({ input: chunk, voice, speed })
  });
  if (!response.ok) {
    let message = "Edge TTS 语音生成失败";
    try { message = (await response.json()).error || message; } catch {}
    throw new Error(message);
  }
  return response.blob();
}

function updateCurrent(index) {
  state.current = index;
  saveProgress();
  renderOutline();
  $("nowReading").textContent = `第 ${index + 1} 段 / 共 ${state.chunks.length} 段`;
}

function clearPlayer() {
  const player = $("audioPlayer");
  player.onended = null;
  player.pause();
  player.removeAttribute("src");
  player.load();
  if (state.activeObjectUrl) URL.revokeObjectURL(state.activeObjectUrl);
  state.activeObjectUrl = null;
}

async function playEdge(index, generation) {
  const player = $("audioPlayer");
  // Cache the generated bytes, not a playing object's URL. Each segment keeps
  // its latest voice/speed version; old URLs can safely be released on advance.
  const chunk = state.chunks[index];
  const voice = $("voiceInput").value;
  const speed = $("speedInput").value;
  const cached = state.audioCache.get(index);
  clearPlayer();
  let blob;
  if (cached?.chunk === chunk && cached.voice === voice && cached.speed === speed) {
    blob = cached.blob;
  } else {
    const controller = new AbortController();
    state.speechAbort = controller;
    try { blob = await fetchEdgeAudio(chunk, voice, speed, controller.signal); }
    finally { if (state.speechAbort === controller) state.speechAbort = null; }
    if (!state.running || generation !== state.generation) return;
    state.audioCache.set(index, { chunk, voice, speed, blob });
    recordActivity("speech_ready_page");
  }
  if (!state.running || generation !== state.generation) return;
  const url = URL.createObjectURL(blob);
  state.activeObjectUrl = url;
  updateCurrent(index);
  player.src = url;
  player.onended = () => {
    if (!state.running || generation !== state.generation || state.activeObjectUrl !== url) return;
    player.onended = null;
    sampleListening(); flushListening();
    void playNext(index + 1);
  };
  updateClock();
  if (!state.paused) await playAudio(generation, url);
}

async function playAudio(generation, url) {
  try {
    await $("audioPlayer").play();
    if (state.running && generation === state.generation && state.activeObjectUrl === url && !state.paused) sampleListening();
  }
  catch (error) {
    if (!state.running || generation !== state.generation || state.activeObjectUrl !== url || state.paused) return;
    // Some mobile browsers require another explicit gesture after loading audio.
    if (error.name === "NotAllowedError") {
      pauseReading();
      setStatus("请点击继续播放");
    } else throw error;
  }
}

async function playNext(index) {
  if (!state.running) return;
  // The timer wins even when audio ends exactly at an article boundary.
  updateClock();
  if (state.paused) { state.pendingIndex = index; return; }
  state.pendingIndex = null;
  if (index >= state.chunks.length) {
    if (state.round >= state.roundLimit) {
      stopReading(true);
      state.current = 0;
      saveProgress();
      setStatus("朗读完成");
      return;
    }
    state.round++;
    renderRound();
    index = 0;
  }
  const generation = state.generation;
  try {
    if ($("engineInput").value === "browser") {
      await browserSpeak(state.chunks[index], index, generation);
      if (generation === state.generation && state.running) void playNext(index + 1);
    } else await playEdge(index, generation);
  } catch (error) {
    if (generation !== state.generation) return;
    stopReading(false);
    setStatus(error.message);
  }
}

function startSessionClock() {
  state.sessionStartedAt = Date.now();
  state.sessionEndsAt = state.sessionStartedAt + Number($("durationInput").value) * 60 * 1000;
  state.timerPaused = false;
  updateProgress(0);
  state.timer = setInterval(updateClock, 500);
}

function startReading() {
  if (!state.chunks.length) prepare();
  if (!state.chunks.length || state.running) return;
  state.running = true;
  state.paused = false;
  state.generation++;
  state.pendingIndex = null;
  const mode = $("playbackMode").value;
  state.roundLimit = mode === "infinite" ? Infinity : Number(mode);
  state.round = 1;
  renderRound();
  // Preserve saved paragraph resume for single play. A new loop always starts
  // from the first paragraph so every counted round is a complete article.
  if (state.roundLimit !== 1) state.current = 0;
  analytics.started = false; analytics.last = null;
  void recordVisit();
  startSessionClock();
  $("startButton").disabled = true;
  $("pauseButton").disabled = false;
  $("stopButton").disabled = false;
  $("playbackMode").disabled = true;
  setStatus("正在朗读");
  void playNext(state.current);
}

function pauseReading(timed = false) {
  if (!state.running) return;
  sampleListening(); flushListening(); analytics.last = null;
  state.paused = true;
  if (timed) {
    state.timerPaused = true;
    clearInterval(state.timer);
    state.timer = null;
  }
  if ($("engineInput").value === "browser") window.speechSynthesis.pause();
  else $("audioPlayer").pause();
  $("pauseButton").textContent = "继续";
  setStatus(timed ? "定时结束，已暂停" : "已暂停");
}

function resumeReading() {
  if (!state.running || !state.paused) return;
  updateClock();
  if (state.timerPaused) startSessionClock();
  state.paused = false;
  $("pauseButton").textContent = "暂停";
  setStatus("正在朗读");
  if (state.pendingIndex !== null) {
    const index = state.pendingIndex;
    state.pendingIndex = null;
    if ($("engineInput").value === "browser") window.speechSynthesis.resume();
    void playNext(index);
  } else if ($("engineInput").value === "browser") window.speechSynthesis.resume();
  else if (state.activeObjectUrl) {
    const generation = state.generation;
    void playAudio(generation, state.activeObjectUrl).catch(error => {
      if (generation === state.generation) { stopReading(false); setStatus(error.message); }
    });
  }
  // With an in-flight audio request, its single existing continuation will
  // start playback when ready; resume must not issue another request.
}

function stopReading(completed = false) {
  sampleListening(); flushListening(); analytics.last = null;
  state.running = false;
  state.paused = false;
  state.timerPaused = false;
  state.pendingIndex = null;
  state.generation++;
  state.speechAbort?.abort(); state.speechAbort = null;
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  clearPlayer();
  $("startButton").disabled = false;
  $("pauseButton").disabled = true;
  $("pauseButton").textContent = "暂停";
  $("stopButton").disabled = true;
  $("playbackMode").disabled = false;
  if (completed) updateProgress(Math.floor((Math.min(Date.now(), state.sessionEndsAt) - state.sessionStartedAt) / 1000));
}

async function readFile(file) {
  if (file.size > 20 * 1024 * 1024) throw new Error("文件太大（上限 20 MB）。");
  stopReading(false); state.chunks = []; state.audioCache.clear(); state.round = 0; renderRound();
  if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
    if (!window.pdfjsLib) throw new Error("PDF 解析库没有加载成功，请检查网络后重试。");
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await window.pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
    const pages = [];
    for (let pageNo = 1; pageNo <= pdf.numPages; pageNo += 1) {
      const page = await pdf.getPage(pageNo);
      const content = await page.getTextContent();
      pages.push(content.items.map((item) => item.str).join(" "));
    }
    $("articleInput").value = pages.join("\n\n");
  } else {
    $("articleInput").value = await file.text();
  }
  updateStats();
  setStatus("文件已载入");
}

async function fetchWebPage() {
  const url = $("urlInput").value.trim();
  if (!url) {
    setStatus("请先粘贴网页链接");
    return;
  }
  $("fetchUrlButton").disabled = true;
  $("fetchUrlButton").textContent = "读取中……";
  setStatus("正在提取网页正文");
  try {
    const response = await fetch("/api/fetch-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url })
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "网页读取失败");
    $("articleInput").value = result.title ? `${result.title}\n\n${result.text}` : result.text;
    updateStats();
    prepare();
    $("urlHint").textContent = `已读取：${result.title || result.url}`;
    setStatus("网页正文已载入");
  } catch (error) {
    setStatus(error.message);
  } finally {
    $("fetchUrlButton").disabled = false;
    $("fetchUrlButton").textContent = "读取网页正文";
  }
}

$("articleInput").addEventListener("input", () => { if (state.running) stopReading(false); state.chunks = []; state.audioCache.clear(); state.round = 0; renderRound(); updateStats(); });
$("engineInput").addEventListener("change", () => { if (state.running) stopReading(false); });
// The native audio control must not bypass the explicit timed/manual pause.
$("audioPlayer").addEventListener("play", () => {
  updateClock();
  if (!state.running || state.paused) $("audioPlayer").pause();
});
$("audioPlayer").addEventListener("timeupdate", updateClock);
document.addEventListener("visibilitychange", updateClock);
$("prepareButton").addEventListener("click", prepare);
$("startButton").addEventListener("click", startReading);
$("pauseButton").addEventListener("click", () => state.paused ? resumeReading() : pauseReading());
$("stopButton").addEventListener("click", () => { stopReading(false); setStatus("已结束"); });
$("speedInput").addEventListener("input", () => { $("speedValue").textContent = `${Number($("speedInput").value).toFixed(1)}×`; });
$("durationInput").addEventListener("input", () => { $("targetLabel").textContent = `/ ${formatTime(Number($("durationInput").value) * 60)}`; });
$("loadDemo").addEventListener("click", () => { $("articleInput").value = demoText; updateStats(); prepare(); });
$("fetchUrlButton").addEventListener("click", fetchWebPage);
$("fileInput").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try { await readFile(file); } catch (error) { setStatus(error.message); }
});

updateStats();
