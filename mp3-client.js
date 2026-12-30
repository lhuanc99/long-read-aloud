// Independent from the playback queue: exporting never pauses, restarts, or
// replaces the currently playing audio, and never uses the Edge audio cache.
(() => {
  const $ = id => document.getElementById(id);
  const state = { config: null, busy: false, job: null, auth: '', fileUrl: null, attempted: false };
  const article = () => $('articleInput').value.trim();
  const count = () => Array.from(article()).length;
  const currency = cents => `试算 ¥${(cents / 100).toFixed(2)}`;
  const fileSize = bytes => bytes < 1024 * 1024 ? `${Math.max(1, Math.ceil(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  const setStatus = text => { $('mp3Status').textContent = text; };
  function updateQuote() {
    const chars = count();
    const tier = state.config?.tiers?.find(item => chars > 0 && chars <= item.maxChars);
    $('mp3Quote').hidden = !state.config?.enabled;
    $('mp3Quote').textContent = state.config?.enabled && tier ? currency(tier.cents) : '—';
    const voice = $('voiceInput').selectedOptions[0]?.textContent || '';
    const speed = Number($('speedInput').value).toFixed(1);
    $('mp3Detail').textContent = `${chars ? `${chars.toLocaleString()} 字 · ` : ''}${voice} · ${speed}× · 整篇文章`;
    $('mp3Generate').disabled = !state.config?.enabled || !tier || state.busy || !$('mp3Rights').checked || !$('mp3Token').value.trim();
    if (!state.busy && !state.job && !state.attempted) setStatus(!state.config ? '暂时无法获取下载配置。' : state.config.enabled && chars > state.config.maxChars
      ? `每次最多 ${state.config.maxChars.toLocaleString()} 字，请拆分后导出。`
      : state.config.enabled ? (state.config.mode === 'local-free-test' ? 'F0 免费资源内部测试，仅限非商业用途。' : '内部测试，不向用户收取费用。Azure 合成可能产生费用。') : '下载功能正在测试，暂未开放。原有朗读功能不受影响。');
  }
  async function getJson(url, options = {}) {
    const response = await fetch(url, { cache:'no-store', credentials:'same-origin', ...options });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '暂时无法完成请求。');
    return data;
  }
  function clearFile() {
    if (state.fileUrl) URL.revokeObjectURL(state.fileUrl);
    state.fileUrl = null;
    $('mp3Download').removeAttribute('href'); $('mp3Download').hidden = true;
    $('mp3Retry').hidden = true;
  }
  function displayJob(job) {
    state.job = job;
    $('mp3Progress').hidden = false;
    $('mp3Progress').max = Math.max(1, job.total);
    $('mp3Progress').value = job.current;
    if (job.status === 'generating') setStatus(`正在生成语音 ${job.current}/${job.total} 段，请保持页面打开。`);
    else if (job.status === 'merging') setStatus('正在合并为一个 MP3 文件…');
    else if (job.status === 'ready') setStatus(`已生成 ${job.chars.toLocaleString()} 字的整篇音频，正在准备下载。`);
  }
  async function getFile() {
    if (!state.job || state.job.status !== 'ready') return;
    state.busy = true; $('mp3Retry').hidden = true; updateQuote();
    try {
      const response = await fetch(`/api/mp3/jobs/${state.job.id}/file`, { headers: { Authorization: state.auth }, cache:'no-store' });
      if (!response.ok || !/^audio\/mpeg/i.test(response.headers.get('content-type') || '')) throw new Error('获取 MP3 文件失败。');
      const blob = await response.blob();
      if (!blob.size) throw new Error('MP3 文件为空。');
      clearFile(); state.fileUrl = URL.createObjectURL(blob);
      $('mp3Download').href = state.fileUrl; $('mp3Download').hidden = false;
      setStatus(`已生成 ${state.job.chars.toLocaleString()} 字 · ${fileSize(blob.size)}。点击保存即可离线收听。`);
    } catch (error) { setStatus(error.message); $('mp3Retry').hidden = false; }
    finally { state.busy = false; updateQuote(); }
  }
  async function generate() {
    if ($('mp3Generate').disabled || state.busy) return;
    const text = article();
    const voice = $('voiceInput').value;
    const speed = Number($('speedInput').value);
    state.auth = 'Bearer ' + $('mp3Token').value.trim();
    state.busy = true; state.job = null; state.attempted = true; clearFile();
    $('mp3Progress').hidden = true;
    setStatus('正在提交整篇文章…'); updateQuote();
    try {
      let job = await getJson('/api/mp3/jobs', { method:'POST', headers:{ 'Content-Type':'application/json', Authorization:state.auth }, body:JSON.stringify({ text, voice, speed, rightsConfirmed:$('mp3Rights').checked }) });
      displayJob(job);
      while (job.status === 'generating' || job.status === 'merging') {
        await new Promise(resolve => setTimeout(resolve, 1500));
        job = await getJson(`/api/mp3/jobs/${job.id}`, { headers:{ Authorization:state.auth } }); displayJob(job);
      }
      if (job.status !== 'ready') throw new Error(job.error || 'MP3 生成失败。');
      await getFile();
    } catch (error) { setStatus(error.message || '生成失败，请稍后重试。'); }
    finally { state.busy = false; updateQuote(); }
  }
  $('mp3Generate').addEventListener('click', () => { void generate(); });
  $('mp3Retry').addEventListener('click', () => { if (!state.busy) void getFile(); });
  for (const id of ['articleInput','speedInput','voiceInput','mp3Token','mp3Rights']) {
    $(id).addEventListener('input', updateQuote); $(id).addEventListener('change', updateQuote);
  }
  // Existing URL, demo and PDF import update the visible article stats programmatically.
  new MutationObserver(updateQuote).observe($('articleStats'), { childList:true, characterData:true, subtree:true });
  window.addEventListener('pagehide', clearFile);
  void getJson('/api/mp3/config').then(config => {
    state.config = config;
    $('mp3TestControls').hidden = !config.enabled;
    $('mp3Generate').textContent = config.enabled ? '生成测试 MP3' : '下载功能即将开放';
    if (config.mode === 'local-free-test') {
      $('mp3TestDisclosure').textContent = 'F0 本机测试：将全文发送给 Azure 免费语音资源；音频仅供非商业测试，不能出售；文件临时保存 1 小时。';
      $('mp3Download').download = '长文朗读-仅供非商业测试.mp3';
    }
    updateQuote();
  }).catch(() => { updateQuote(); });
})();
