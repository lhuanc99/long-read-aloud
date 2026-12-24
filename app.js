const $ = (id) => document.getElementById(id);

const state = {
  chunks: [],
  current: 0,
  running: false,
  paused: false,
  sessionStartedAt: 0,
  sessionEndsAt: 0,
  timer: null,
  audioCache: new Map(),
  activeObjectUrl: null
};

const demoText = `《论持久战》节选\n\n战争的伟力之最深厚的根源，存在于民众之中。抗日战争不是少数人的事业，而是全民族的事业。只要把广大人民组织起来、武装起来，战争就有了最可靠的基础。\n\n对于长期战争，不能只看眼前的强弱，也不能只看一时的进退。战争的发展有自己的规律，正确认识这些规律，才能在困难中找到主动。\n\n这段示例文字用于测试分段、进度和连续朗读功能。你可以替换成自己的文章。`;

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
  return chunks;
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
  state.current = Number(localStorage.getItem("reader-progress") || 0);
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
  localStorage.setItem("reader-progress", String(state.current));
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

async function fetchEdgeAudio(chunk, index) {
  const response = await fetch("/api/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input: chunk, voice: $("voiceInput").value, speed: $("speedInput").value })
  });
  if (!response.ok) {
    let message = "Edge TTS 语音生成失败";
    try { message = (await response.json()).error || message; } catch {}
    throw new Error(message);
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  state.audioCache.set(index, url);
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
  let url = state.audioCache.get(index);
  if (!url) url = await fetchEdgeAudio(state.chunks[index], index);
  if (!state.running) return;
  updateCurrent(index);
  player.src = url;
  player.onended = () => {
    if (state.running && !state.paused) playNext(index + 1);
  };
  await player.play();
  if (index + 1 < state.chunks.length && !state.audioCache.has(index + 1)) {
    fetchEdgeAudio(state.chunks[index + 1], index + 1).catch(() => {});
  }
}

async function playNext(index) {
  if (!state.running || index >= state.chunks.length) {
    if (index >= state.chunks.length) stopReading(true);
    return;
  }
  if (Date.now() >= state.sessionEndsAt) return;
  state.paused = false;
  try {
    if ($("engineInput").value === "browser") await browserSpeak(state.chunks[index], index);
    else await playOpenAi(index);
    if ($("engineInput").value === "browser" && state.running && !state.paused) await playNext(index + 1);
  } catch (error) {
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
  else $("audioPlayer").play();
  $("pauseButton").textContent = "暂停";
  setStatus("正在朗读");
}

function stopReading(completed = false) {
  state.running = false;
  state.paused = false;
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  $("audioPlayer").pause();
  $("startButton").disabled = false;
  $("pauseButton").disabled = true;
  $("pauseButton").textContent = "暂停";
  $("stopButton").disabled = true;
  if (completed) updateProgress(Number($("durationInput").value) * 60);
}

async function readFile(file) {
  if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
    if (!window.pdfjsLib) throw new Error("PDF 解析库没有加载成功，请检查网络后重试。");
    const data = new Uint8Array(await file.arrayBuffer());
    const pdf = await window.pdfjsLib.getDocument({ data }).promise;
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

$("articleInput").addEventListener("input", updateStats);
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
