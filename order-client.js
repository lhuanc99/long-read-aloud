// Local simulator and official test-mode checkout only; no live payment or Azure calls.
(() => {
  const $=id=>document.getElementById(id);
  let STORAGE='reader-order-sandbox-v1';
  let config, credential=null, order=null, busy=false, fileUrl=null, poll=null;
  const getInput=()=>({text:$('articleInput').value.trim(),voice:$('voiceInput').value,speed:Number($('speedInput').value),provider:$('orderProvider').value,rightsConfirmed:$('orderRights').checked});
  const tier=()=>config?.tiers.find(t=>Array.from(getInput().text).length>0&&Array.from(getInput().text).length<=t.maxChars);
  const waffoTest=()=>config?.mode==='waffo-test';
  const platformTest=()=>config?.mode==='fastspring-test'||waffoTest();
  const labelFor=provider=>provider==='waffo'?'Waffo 测试':provider==='wechat'?'微信支付':provider==='fastspring'?'FastSpring 测试':'支付宝';
  const recoveryCode=c=>c?c.id+'.'+c.token:'';
  function parseCode(value) {
    const parts=value.trim().split('.');
    if(parts.length!==2||!(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/).test(parts[0])||!(/^[a-f0-9]{64}$/).test(parts[1]))return null;
    return {id:parts[0],token:parts[1]};
  }
  const status=message=>{$('orderStatus').textContent=message;};
  const stopPolling=()=>{clearTimeout(poll);poll=null;};
  function clearFile() { if(fileUrl) URL.revokeObjectURL(fileUrl); fileUrl=null; $('orderFile').hidden=true; $('orderFile').removeAttribute('href'); }
  function show(id,visible) { $(id).hidden=!visible; }
  function render() {
    const auth=!!$('orderToken').value.trim();
    $('orderCreate').disabled=busy||!auth||!tier()||!$('orderRights').checked;
    show('orderCreate',!credential);
    show('orderRecoverPanel',!credential);
    show('orderCredentialPanel',!!credential);
    $('orderCredential').value=recoveryCode(credential);
    $('orderRecover').disabled=busy||!auth||!$('orderRecoverCode').value.trim();
    const selected=tier(), n=Array.from(getInput().text).length;
    $('orderQuote').textContent=order?(`${order.chars.toLocaleString()} 字 · 已锁定测试价 ¥${(order.amountCents/100).toFixed(2)}（实际 ¥0）`):selected?`${n.toLocaleString()} 字 · 单次测试价 ¥${(selected.cents/100).toFixed(2)}（实际 ¥0）`:n?'超过 30,000 字，暂不接受此文章的订单。':'请输入文章，自动计算单次下载价格。';
    show('orderPay',!!order&&order.payment==='pending'&&!order.quoteExpired&&(!platformTest()||!order.checkoutState||order.checkoutState==='not-started'));
    const checkoutUrl=platformTest()&&order?.payment==='pending'&&order.checkoutUrl;
    show('orderCheckout',!!checkoutUrl);
    if(checkoutUrl) $('orderCheckout').href=checkoutUrl; else $('orderCheckout').removeAttribute('href');
    show('orderRefresh',!!credential);
    show('orderRetry',order?.payment==='paid'&&order.fulfillment==='failed'&&order.attempts<3);
    show('orderDownload',order?.fulfillment==='ready'&&!fileUrl);
    show('orderNew',!!credential);
    show('orderProgress',!!order&&order.payment==='paid');
    $('orderProgress').max=Math.max(1,order?.total||1);
    $('orderProgress').value=order?.current||0;
    for(const id of ['orderPay','orderRefresh','orderRetry','orderDownload']) $(id).disabled=busy||!auth;
    $('orderNew').disabled=busy;
    if(order) {
      const label=labelFor(order.provider);
      const amount=(order.amountCents/100).toFixed(2);
      $('orderPay').textContent=platformTest()?'创建官方测试收银台（实际 ¥0）':`模拟${label} ¥${amount}（实际 ¥0）`;
    }
  }
  function remember(value) { credential=value;try{if(value) sessionStorage.setItem(STORAGE,JSON.stringify(value));else sessionStorage.removeItem(STORAGE);}catch{} }
  function restore() {
    try {
      const c=JSON.parse(sessionStorage.getItem(STORAGE)||'null');
      if(c&&/^[a-f0-9-]{36}$/.test(c.id)&&/^[a-f0-9]{64}$/.test(c.token)) credential=c;
    } catch {}
  }
  function headers(method) { return {Authorization:'Bearer '+$('orderToken').value.trim(),'X-Order-Token':credential.token,...(method==='POST'?{'Content-Type':'application/json'}:{})}; }
  async function request(url,method='GET',body) {
    const response=await fetch(url,{method,headers:headers(method),cache:'no-store',...(body?{body:JSON.stringify(body)}:{})});
    const result=await response.json();
    if(!response.ok) { const error=new Error(result.error||'请求失败，请重试。');error.status=response.status;throw error; }
    return result;
  }
  function display(result) {
    order=result;
    const base=`${labelFor(result.provider)} · ${result.chars.toLocaleString()} 字 · 试算 ¥${(result.amountCents/100).toFixed(2)} · 实付 ¥0`;
    const detail=result.payment==='pending'?(platformTest()?
      (result.checkoutUrl?(waffoTest()?'请完成官方模拟付款，再回到本页点击“查询并核对付款”，不需要实际扫码转账。':'已创建收银台；请在新标签页完成官方测试订单，本站等候签名回调。'):
        ['failed','expired','creating'].includes(result.checkoutState)?'收银台暂不可用，请查询状态或创建新的测试订单。':
        result.quoteExpired?'试算已过期，请创建新订单。':'尚未创建官方测试收银台。'):
      result.quoteExpired?'试算已过期，请创建新订单。':'等待模拟支付。'):
      ({queued:'已确认模拟支付，等待生成。',generating:`正在生成测试文件 ${result.current}/${result.total} 段。`,ready:'静音 MP3 已生成，可以保存。',failed:result.error||'生成失败。',expired:'文件保存期已结束。'})[result.fulfillment];
    status(base+' · '+detail);
    render();
    stopPolling();
    if(['queued','generating'].includes(result.fulfillment)||(platformTest()&&!waffoTest()&&result.payment==='pending'&&result.checkoutUrl)) poll=setTimeout(()=>void refresh(),platformTest()?3500:1200);
  }
  function url(suffix='') { return '/api/mp3/orders/'+credential.id+suffix; }
  async function task(fn) {
    if(busy) return;
    busy=true;render();
    try { await fn(); } catch(error) { status(error.message||'请求失败。'); }
    finally { busy=false;render(); }
  }
  function create() {
    void task(async()=>{
      if(credential||!tier()) return;
      const bytes=crypto.getRandomValues(new Uint8Array(32));
      remember({id:crypto.randomUUID(),token:Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')});
      const input={...getInput(),id:credential.id,expectedAmountCents:tier().cents};
      try { display(await request('/api/mp3/orders','POST',input)); }
      catch(error) {
        // Retain the credential on ambiguous network failures; allow lookup first.
        if([400,403,409,413,415].includes(error.status)) remember(null);
        throw error;
      }
    });
  }
  function refresh() { if(credential) return task(async()=>display(await request(url()))); }
  function verifyOrRefresh() { if(waffoTest()&&credential&&order?.payment==='pending'&&['ready','expired'].includes(order.checkoutState))return act('/verify-payment'); return refresh(); }
  function recover() { void task(async()=>{
    if(credential)return;
    const c=parseCode($('orderRecoverCode').value);
    if(!c)throw new Error('取件码格式不正确，请复制完整订单取件码。');
    credential=c;
    try {const result=await request(url());remember(c);$('orderRecoverCode').value='';display(result);}
    catch(error){credential=null;throw error;}
  }); }
  function act(suffix) { if(credential) return task(async()=>display(await request(url(suffix),'POST',{}))); }
  function download() { void task(async()=>{
    const response=await fetch(url('/file'),{headers:headers('GET'),cache:'no-store'});
    if(!response.ok||!/^audio\/mpeg/i.test(response.headers.get('content-type')||'')) throw new Error('测试文件暂不可用，请查询订单后重试。');
    const blob=await response.blob(); if(!blob.size) throw new Error('文件为空。');
    clearFile();fileUrl=URL.createObjectURL(blob);$('orderFile').href=fileUrl;show('orderFile',true);
    status('静音测试 MP3 已准备好，请点击保存。');
  }); }
  $('orderCreate').addEventListener('click',create);
  $('orderPay').addEventListener('click',()=>void act(platformTest()?'/checkout':'/simulate-payment'));
  $('orderRefresh').addEventListener('click',()=>void verifyOrRefresh());
  $('orderRecover').addEventListener('click',recover);
  $('orderReveal').addEventListener('click',()=>{
    const field=$('orderCredential');field.type=field.type==='text'?'password':'text';
    $('orderReveal').textContent=field.type==='text'?'隐藏取件码':'显示取件码';
  });
  $('orderCopy').addEventListener('click',()=>{void task(async()=>{
    if(!credential)return;
    try {await navigator.clipboard.writeText(recoveryCode(credential));status('取件码已复制，请私下保存；不要发给他人。');}
    catch { $('orderCredential').type='text';$('orderReveal').textContent='隐藏取件码';$('orderCredential').select?.();status('请手动复制取件码并妥善保存。');}
  });});
  $('orderRetry').addEventListener('click',()=>void act('/retry'));
  $('orderDownload').addEventListener('click',download);
  $('orderNew').addEventListener('click',()=>{
    if(credential&&!window.confirm('返回新订单将移除此页面保存的旧订单凭证，确定继续？')) return;
    stopPolling();clearFile();remember(null);order=null;$('orderCredential').type='password';$('orderReveal').textContent='显示取件码';status(platformTest()?'创建官方测试订单。':'请选择模拟支付方式。');render();
  });
  for(const id of ['articleInput','voiceInput','speedInput','orderToken','orderRights','orderProvider','orderRecoverCode']) {
    $(id).addEventListener('input',render);$(id).addEventListener('change',render);
  }
  new MutationObserver(render).observe($('articleStats'),{childList:true,characterData:true,subtree:true});
  window.addEventListener('pagehide',()=>{stopPolling();clearFile();});
  void fetch('/api/mp3/order-config',{cache:'no-store'}).then(r=>r.json()).then(value=>{
    if(!value.enabled) return;
    config=value;
    if(platformTest()){
      STORAGE=waffoTest()?'reader-waffo-guest-v1':'reader-fastspring-test-v1';
      $('orderDisclosure').textContent=waffoTest()?'Waffo 免注册单次下载测试 · 实际支付 ¥0 · 使用测试模拟器，严禁真实扫码付款。核对成功后生成静音 MP3；请保存订单取件码。':'FastSpring 官方测试收银台 · 不发生真实扣款 · 到账回调验证后生成静音测试 MP3。真实微信、支付宝及 Azure 下载尚未开放。';
      $('orderProviderLabel').textContent='支付平台（测试）';
      $('orderCreate').textContent=waffoTest()?'创建单次下载测试订单':'创建 FastSpring 测试订单';
      if(waffoTest()) $('orderRefresh').textContent='查询并核对付款';
      const optionValue=waffoTest()?'waffo':'fastspring';
      for(const option of $('orderProvider').options){option.hidden=option.value!==optionValue;option.disabled=option.value!==optionValue;}
      $('orderProvider').value=optionValue;
    }
    restore();show('orderSandbox',true);
    $('mp3Generate').style.display='none';
    if(credential) status('存在上次测试订单，输入测试口令后点击查询。');
    render();
  }).catch(()=>{});
})();
