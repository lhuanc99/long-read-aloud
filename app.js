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
  speechAbort: null
};

const demoText = `阅读是一种主动探索。每天留出一小段时间，把注意力放在自己感兴趣的问题上，也是一种积累知识的方法。\n\n你可以在散步、通勤或休息时听一篇文章，随时暂停，再继续听。\n\n这段示例文字用于测试分段、进度和连续朗读功能。你可以替换成自己的文章。`;

function getPreference(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function setPreference(key, value) {
  try { localStorage.setItem(key, value); } catch {}
}
// Basic page counting has no persistent visitor ID. Respect an existing opt-out
// and browser privacy signals when no separate choice has been made.
const pagePreference = getPreference("reader-page-count");
const privacySignal = navigator.globalPrivacyControl === true || navigator.doNotTrack === "1" || window.doNotTrack === "1";
const pageCount = {
  enabled: pagePreference === "yes" || (pagePreference !== "no" && getPreference("reader-statistics") !== "no" && !privacySignal),
  sent: false,
  pending: false
};
async function recordPageView() {
  if (!pageCount.enabled || pageCount.sent || pageCount.pending || document.visibilityState === "hidden" || document.prerendering) return;
  pageCount.pending = true;
  try {
    const response = await fetch("/api/analytics", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "page_view" }), credentials: "omit", referrerPolicy: "no-referrer", keepalive: true
    });
    if (response.ok) pageCount.sent = true;
  } catch {
    // Statistics must never prevent normal reading.
  } finally { pageCount.pending = false; }
}
$("pageCountOptIn").checked = pageCount.enabled;
$("pageCountOptIn").addEventListener("change", event => {
  pageCount.enabled = event.target.checked;
  setPreference("reader-page-count", pageCount.enabled ? "yes" : "no");
  if (pageCount.enabled) void recordPageView();
});
document.addEventListener("visibilitychange", () => { if (!document.hidden) void recordPageView(); });
document.addEventListener("prerenderingchange", () => { void recordPageView(); });
void recordPageView();

const analytics = { enabled: getPreference("reader-statistics") === "yes", visitPending: false, visitDay: "", started: false, seconds: 0, last: null };
function sendStatistic(body) {
  if (!analytics.enabled) return Promise.resolve(false);
  return fetch("/api/analytics", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body), keepalive: true
  }).then(res => res.ok, () => false);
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
  if (!analytics.enabled || !state.running || analytics.started) return;
  analytics.started = true;
  void recordVisit();
  void sendStatistic({ event: "read_start" });
}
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
  if (!analytics.enabled || !playing) return;
  recordStart();
  if (previous?.playing && previous.browser === browser) {
    const elapsed = (now - previous.now) / 1000;
    if (browser) analytics.seconds += Math.min(elapsed, 3);
    else if (previous.src === current.src) analytics.seconds += Math.min(elapsed, Math.max(0, current.time - previous.time), 60);
  }
  if (analytics.seconds >= 30) flushListening();
}
$("analyticsOptIn").checked = analytics.enabled;
$("analyticsOptIn").addEventListener("change", event => {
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
  // Keep a local-only fingerprint to avoid using another article's progress.
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
  state.articleKey = text.length + ":" + (hash >>> 0).toString(16);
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
  if (!state.running) return;
  const elapsed = Math.floor((Date.now() - state.sessionStartedAt) / 1000);
  updateProgress(elapsed);
  if (Date.now() >= state.sessionEndsAt) {
    stopReading(true);
    setStatus("本次朗读完成");
  }
}

function saveProgress() {
  setPreference("reader-progress-v2", JSON.stringify({article: state.articleKey, index: state.current}));
}

function browserSpeak(chunk, index) {
  return new Promise((resolve, reject) => {
    if (!("speechSynthesis" in window)) return reject(new Error("当前浏览器不支持本地语音。"));
    const utterance = new SpeechSynthesisUtterance(chunk);
    utterance.lang = /[\u4e00-\u9fff]/.test(chunk) ? "zh-CN" : "en-US";
    utterance.rate = Number($("speedInput").value);
    utterance.onend = resolve;
    utterance.onerror = (event) => reject(new Error(event.error || "浏览器语音播放失败"));
    utterance.onstart = () => updateCurrent(index);
    window.speechSynthesis.speak(utterance);
  });
}

async function fetchEdgeAudio(chunk, index, signal) {
  const response = await fetch("/api/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({ input: chunk, voice: $("voiceInput").value, speed: $("speedInput").value })
  });
  if (!response.ok) {
    let message = "Edge TTS 语音生成失败";
    try { message = (await response.json()).error || message; } catch {}
    throw new Error(message);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  return url;
}

function updateCurrent(index) {
  state.current = index;
  saveProgress();
  renderOutline();
  $("nowReading").textContent = `第 ${index + 1} 段 / 共 ${state.chunks.length} 段`;
}

async function playOpenAi(index) {
  const player = $("audioPlayer");
  const generation = state.generation;
  const controller = new AbortController();
  state.speechAbort = controller;
  const url = await fetchEdgeAudio(state.chunks[index], index, controller.signal);
  if (!state.running || generation !== state.generation) { URL.revokeObjectURL(url); return; }
  if (state.activeObjectUrl) URL.revokeObjectURL(state.activeObjectUrl);
  state.activeObjectUrl = url;
  updateCurrent(index);
  player.src = url;
  player.onended = () => {
    sampleListening(); flushListening();
    if (state.running && !state.paused && generation === state.generation) playNext(index + 1);
  };
  if (!state.paused) await player.play();
}

async function playNext(index) {
  if (!state.running || index >= state.chunks.length) {
    if (index >= state.chunks.length) stopReading(true);
    return;
  }
  if (Date.now() >= state.sessionEndsAt) return;
  state.paused = false;
  const generation = state.generation;
  try {
    if ($("engineInput").value === "browser") await browserSpeak(state.chunks[index], index);
    else await playOpenAi(index);
    if (generation === state.generation && $("engineInput").value === "browser" && state.running && !state.paused) await playNext(index + 1);
  } catch (error) {
    if (generation !== state.generation) return;
    stopReading(false);
    setStatus(error.message);
  }
}

function startReading() {
  if (!state.chunks.length) prepare();
  if (!state.chunks.length) return;
  if (state.running) return;
  state.running = true;
  state.paused = false;
  state.generation++;
  analytics.started = false; analytics.last = null;
  void recordVisit();
  state.sessionStartedAt = Date.now();
  state.sessionEndsAt = Date.now() + Number($("durationInput").value) * 60 * 1000;
  $("startButton").disabled = true;
  $("pauseButton").disabled = false;
  $("stopButton").disabled = false;
  setStatus("正在朗读");
  state.timer = setInterval(updateClock, 500);
  playNext(state.current);
}

function pauseReading() {
  if (!state.running) return;
  sampleListening(); flushListening(); analytics.last = null;
  state.paused = true;
  if ($("engineInput").value === "browser") window.speechSynthesis.pause();
  else $("audioPlayer").pause();
  $("pauseButton").textContent = "继续";
  setStatus("已暂停");
}

function resumeReading() {
  if (!state.running) return;
  state.paused = false;
  if ($("engineInput").value === "browser") window.speechSynthesis.resume();
  else if ($("audioPlayer").getAttribute("src")) $("audioPlayer").play().catch(() => setStatus("请点击播放器继续播放"));
  $("pauseButton").textContent = "暂停";
  setStatus("正在朗读");
}

function stopReading(completed = false) {
  sampleListening(); flushListening(); analytics.last = null;
  state.running = false;
  state.paused = false;
  state.generation++;
  state.speechAbort?.abort(); state.speechAbort = null;
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  $("audioPlayer").pause();
  $("audioPlayer").onended = null;
  $("audioPlayer").removeAttribute("src");
  $("audioPlayer").load();
  if (state.activeObjectUrl) URL.revokeObjectURL(state.activeObjectUrl);
  state.activeObjectUrl = null;
  $("startButton").disabled = false;
  $("pauseButton").disabled = true;
  $("pauseButton").textContent = "暂停";
  $("stopButton").disabled = true;
  if (completed) updateProgress(Number($("durationInput").value) * 60);
}

async function readFile(file) {
  if (file.size > 20 * 1024 * 1024) throw new Error("文件太大（上限 20 MB）。");
  stopReading(false); state.chunks = [];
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

$("articleInput").addEventListener("input", () => { if (state.running) stopReading(false); state.chunks = []; updateStats(); });
$("engineInput").addEventListener("change", () => { if (state.running) stopReading(false); });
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
