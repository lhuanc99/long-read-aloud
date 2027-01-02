import http from "node:http";
import { RequestError, fetchPublicPage } from "./safety.js";
import fs from "node:fs/promises";
import { existsSync, createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createMp3Manager, readExportConfig, MP3_MIME } from "./mp3-export.js";
import { createOrderSandbox, readOrderSandboxConfig } from "./order-sandbox.js";
import { createFastSpringTest, readFastSpringTestConfig } from "./fastspring-test.js";
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const publicCandidate = path.join(root, "public");
const publicDir = existsSync(publicCandidate) ? publicCandidate : root;
const port = Number(process.env.PORT || 8787);
const edgePython = path.join(root, ".venv", "bin", "python");
const host = process.env.HOST || "0.0.0.0";

try {
  const envFile = await fs.readFile(path.join(root, ".env"), "utf8");
  for (const line of envFile.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*["']?(.*?)["']?\s*$/);
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
  }
} catch {
  // .env is optional; environment variables still work.
}

const mp3 = createMp3Manager(readExportConfig(process.env.MP3_ORDER_MODE==="waffo-test"?{...process.env,MP3_EXPORT_MODE:"preview"}:process.env, host));
const fsTest = readFastSpringTestConfig(process.env, host);
// Waffo guest flow is local-only and omitted from the production Docker image.
const guestRequested=process.env.MP3_ORDER_MODE==='waffo-test'&&['127.0.0.1','::1'].includes(host)&&!process.env.RENDER&&process.env.NODE_ENV!=='production';
let orders=fsTest.enabled ? createFastSpringTest(fsTest) : createOrderSandbox(readOrderSandboxConfig(process.env, host));
if(guestRequested) {
  const {readGuestConfig,createGuestTest}=await import('./waffo-billing-sandbox/guest.js');
  orders=createGuestTest(readGuestConfig(process.env,host,root));
}

// Production payment modules load only when explicitly enabled. The public
// reader stays available if payment credentials or cloud dependencies fail.
let liveService=null;
if(process.env.READER_LIVE_MODE==='enabled'){
  try{const {startLiveService}=await import('./production-pay/http.mjs');liveService=startLiveService(process.env);}catch{console.warn('LIVE payment unavailable; reader remains free');}
}

function decodeHtmlEntities(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text
    .replace(/&#(x[0-9a-f]+|\d+);?/gi, (_, code) => {
      const value = code.toLowerCase().startsWith("x") ? parseInt(code.slice(1), 16) : parseInt(code, 10);
      return Number.isInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : "";
    })
    .replace(/&([a-z]+);/gi, (_, name) => named[name.toLowerCase()] || " ");
}

function extractReadableText(html) {
  const title = decodeHtmlEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || ["", ""])[1]).trim();
  const contentMatch = html.match(/<(article|main)\b[^>]*>([\s\S]*?)<\/\1>/i);
  let content = contentMatch ? contentMatch[2] : html;
  content = content
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|iframe|nav|footer|header|aside|form)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>(?=.)/gi, "\n")
    .replace(/<\/(p|div|section|article|main|li|h[1-6]|tr|blockquote)>/gi, "\n\n")
    .replace(/<[^>]+>/g, " ");
  const text = decodeHtmlEntities(content)
    .replace(/[\u00a0\t ]+/g, " ")
    .replace(/ *\n+ */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}

function decodeWebPage(data, contentType) {
  const headerCharset = contentType.match(/charset\s*=\s*["']?([^;\s"']+)/i)?.[1];
  const probe = data.subarray(0, 8192).toString("latin1");
  const metaCharset = probe.match(/charset\s*=\s*["']?\s*([^"'\s>]+)/i)?.[1];
  let charset = (headerCharset || metaCharset || "utf-8").toLowerCase();
  if (charset === "gb2312" || charset === "gbk") charset = "gb18030";
  try {
    return new TextDecoder(charset).decode(data);
  } catch {
    return new TextDecoder("utf-8").decode(data);
  }
}

const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

function json(response, status, body) {
  if (!response.destroyed && !response.writableEnded) {
    response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    response.end(JSON.stringify(body));
  }
}

async function readRawBody(request, limit) {
  if (Number(request.headers["content-length"]) > limit) throw new RequestError(413, "请求内容太大。");
  if (!/^application\/json(?:;|$)/i.test(request.headers["content-type"] || "")) {
    throw new RequestError(415, "请求必须是 JSON。");
  }
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new RequestError(413, "请求内容太大。");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function readBody(request, limit) {
  const raw=await readRawBody(request,limit);
  try {
    const body = JSON.parse(raw.toString("utf8"));
    if (!body || Array.isArray(body) || typeof body !== "object") throw new Error();
    return body;
  } catch { throw new RequestError(400, "请求格式不正确。"); }
}

const limits = {
  speech: { max: 120, parallel: 4, count: 0, active: 0, since: 0 },
  page: { max: 60, parallel: 4, count: 0, active: 0, since: 0 },
  analytics: { max: 600, parallel: 20, count: 0, active: 0, since: 0 },
  mp3: { max: 30, parallel: 2, count: 0, active: 0, since: 0 }
};
async function limited(key, response, action) {
  const entry = limits[key];
  const now = Date.now();
  if (now - entry.since >= 60000) { entry.since = now; entry.count = 0; }
  if (entry.active >= entry.parallel || entry.count >= entry.max) {
    response.setHeader("Retry-After", "15");
    throw new RequestError(429, "服务暂时繁忙，请稍后再试。");
  }
  entry.count++; entry.active++;
  try { await action(); } finally { entry.active--; }
}

async function createSpeech(request, response) {
  const body = await readBody(request, 32 * 1024);
  if (typeof body.input !== "string" || !body.input.trim()) throw new RequestError(400, "缺少要朗读的文字。");
  const input = body.input.trim();
  if (input.length > 4096) throw new RequestError(413, "单段文字过长，请重新分析文章。");
  const speed = Math.min(2, Math.max(0.5, Number(body.speed) || 1));
  const rate = Math.round((speed - 1) * 100);
  await new Promise(resolve => {
    const child = spawn(edgePython, [path.join(root, "edge_tts_generate.py")], {stdio:["pipe","pipe","ignore"]});
    const output = []; let size = 0; let failed = false;
    let timer;
    const kill = () => { failed = true; child.kill("SIGKILL"); };
    const finish = () => { clearTimeout(timer); response.off("close", kill); resolve(); };
    response.on("close", kill);
    timer = setTimeout(kill, 45000);
    child.stdout.on("data", chunk => {
      size += chunk.length;
      if (size > 12 * 1024 * 1024) kill();
      else if (!failed) output.push(chunk);
    });
    child.stdin.on("error", () => {});
    child.on("error", () => { failed = true; });
    child.on("close", code => {
      if (!response.destroyed && !response.writableEnded) {
        if (failed || code !== 0 || !size) {
          json(response, 502, { error: "在线语音暂时不可用，请重试或切换浏览器本地语音。" });
        } else {
          response.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" });
          response.end(Buffer.concat(output));
        }
      }
      finish();
    });
    child.stdin.end(JSON.stringify({ input, voice: typeof body.voice === "string" ? body.voice.slice(0, 64) : "", rate }));
  });
}

async function fetchWebPage(request, response) {
  const body = await readBody(request, 8192);
  if (typeof body.url !== "string" || body.url.length > 4096) throw new RequestError(400, "网页链接无效或过长。");
  const upstream = await fetchPublicPage(body.url.trim());
  const result = extractReadableText(decodeWebPage(upstream.data, upstream.contentType));
  if (result.text.length < 30) throw new RequestError(400, "没有提取到足够的正文，可能是登录页或动态网页。");
  json(response, 200, { ...result, url: upstream.url });
}

let daily = null;
async function recordAnalytics(request, response) {
  const body = await readBody(request, 256);
  // Respect privacy signals at the server too.
  if (request.headers["sec-gpc"] === "1" || request.headers.dnt === "1") {
    response.writeHead(204, { "Cache-Control": "no-store" }); response.end(); return;
  }
  // Accept only a tiny allowlist of non-identifying values. Never log the request itself.
  const valid = (body.event === "page_view" && Object.keys(body).length === 1) ||
    (body.event === "visit" && typeof body.returning === "boolean" && Object.keys(body).length === 2) ||
    (["read_start","download_interest","activity_view","read_page","speech_ready_page","download_page"].includes(body.event) && Object.keys(body).length === 1) ||
    (body.event === "listen" && Number.isInteger(body.seconds) && body.seconds >= 1 && body.seconds <= 60 && Object.keys(body).length === 2);
  if (!valid) throw new RequestError(400, "统计事件格式不正确。");
  const date = new Date().toISOString().slice(0, 10);
  if (!daily || daily.date !== date) daily = { date, pageViews: 0, visits: 0, returning: 0, readStarts: 0, listenSeconds: 0, downloadInterest: 0, activityViews: 0, readPages: 0, speechReadyPages: 0, downloadPages: 0 };
  if (body.event === "page_view") daily.pageViews++;
  if (body.event === "visit") { daily.visits++; if (body.returning) daily.returning++; }
  if (body.event === "read_start") daily.readStarts++;
  if (body.event === "download_interest") daily.downloadInterest++;
  if (body.event === "activity_view") daily.activityViews++;
  if (body.event === "read_page") daily.readPages++;
  if (body.event === "speech_ready_page") daily.speechReadyPages++;
  if (body.event === "download_page") daily.downloadPages++;
  if (body.event === "listen") daily.listenSeconds += body.seconds;
  console.log("ANALYTICS " + JSON.stringify({ date, event: body.event,
    ...(body.event === "visit" ? { returning: body.returning } : {}),
    ...(body.event === "listen" ? { seconds: body.seconds } : {}), totalsSinceRestart: daily }));
  response.writeHead(204, { "Cache-Control": "no-store" }); response.end();
}

const staticFiles = new Set(["/robots.txt", "/sitemap.xml", "/index.html", "/app.js", "/mp3-client.js", "/order-client.js", "/styles.css", "/manifest.json", "/terms.html", "/privacy.html", "/acceptable-use.html", "/pricing.html", "/info.css", "/checkout.html", "/checkout.js", "/checkout.css", "/purchase.html", "/purchase.js", "/purchase.css", "/purchase-link.js"]);
async function serveStatic(request, response) {
  const pathname = request.url.split("?")[0];
  const requested = pathname === "/" ? "/index.html" : pathname;
  if (!staticFiles.has(requested)) { response.writeHead(404); response.end("Not found"); return; }
  try {
    const filePath = path.join(publicDir, requested.slice(1));
    const data = await fs.readFile(filePath);
    response.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache",
      ...(["/checkout.html", "/purchase.html"].includes(requested) ? { "X-Robots-Tag": "noindex, follow" } : {})
    });
    response.end(data);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
}

const server = http.createServer({ requestTimeout: 30000, headersTimeout: 10000, maxHeaderSize: 8192 }, async (request, response) => {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("X-Frame-Options", "DENY");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline'; connect-src 'self' https://cdnjs.cloudflare.com; worker-src 'self' blob:; media-src 'self' blob:; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
  try {
    if(request.url?.startsWith('/api/live-orders/')){
      if(liveService&&await liveService.route(request,response))return;
      if(request.method==='GET'&&request.url==='/api/live-orders/config')return json(response,200,{enabled:false,acceptNew:false,mode:'preview',tiers:[]});
      if(request.method==='POST'&&request.url==='/api/live-orders/notify'){response.writeHead(503,{'Content-Type':'text/plain','Cache-Control':'no-store'});return response.end('failure');}
      return json(response,503,{error:'正式下载尚未开放。'});
    }
    // Signed service-to-service callback: do not run it through browser auth or
    // parse its bytes before verifying the signature. No route accepts a paid flag.
    if(request.method==="POST" && request.url==="/api/mp3/fastspring/webhook") {
      if(!fsTest.enabled||typeof orders.webhook!=="function") throw new RequestError(503,"测试回调尚未开放。");
      return await limited("mp3",response,async()=>{
        const raw=await readRawBody(request,1024*1024);
        json(response,200,orders.webhook(raw,request.headers["x-fs-signature"]));
      });
    }
    if (request.method === "GET" && request.url === "/api/mp3/order-config") return json(response, 200, orders.publicConfig());
    if (request.method === "GET") {
      const match = request.url.match(/^\/api\/mp3\/orders\/([a-f0-9-]{36})(\/file)?$/);
      if (match) {
        orders.authorize(request.headers.authorization);
        const token=request.headers["x-order-token"];
        if (!match[2]) return json(response, 200, orders.status(match[1],token));
        const file=await orders.download(match[1],token);
        response.writeHead(200, { "Content-Type":MP3_MIME, "Content-Length":file.bytes,
          "Content-Disposition":"attachment; filename=long-read-sandbox.mp3","Cache-Control":"no-store" });
        await pipeline(createReadStream(file.path),response);
        return;
      }
    }
    if (request.method === "GET" && request.url === "/api/mp3/config") return json(response, 200, mp3.publicConfig());
    if (request.method === "GET") {
      const match = request.url.match(/^\/api\/mp3\/jobs\/([a-f0-9-]{36})(\/file)?$/);
      if (match) {
        if (!match[2]) return json(response, 200, mp3.status(match[1], request.headers.authorization));
        const file = mp3.download(match[1], request.headers.authorization);
        response.writeHead(200, { "Content-Type": MP3_MIME, "Content-Length": file.bytes,
          "Content-Disposition": "attachment; filename=long-read-aloud.mp3", "Cache-Control": "no-store" });
        await pipeline(createReadStream(file.path), response);
        return;
      }
    }
    if (request.method === "POST") {
      if (request.headers["sec-fetch-site"] === "cross-site" ||
          (request.headers.origin && !["http://" + request.headers.host, "https://" + request.headers.host].includes(request.headers.origin))) {
        throw new RequestError(403, "不允许跨站请求。");
      }
      if (request.url === "/api/mp3/orders") {
        orders.authorize(request.headers.authorization);
        return await limited("mp3",response,async()=>{
          const body=await readBody(request,400*1024);
          json(response,201,orders.create(body,request.headers["x-order-token"]));
        });
      }
      const orderAction=request.url.match(/^\/api\/mp3\/orders\/([a-f0-9-]{36})\/(simulate-payment|retry|checkout|verify-payment)$/);
      if (orderAction) {
        orders.authorize(request.headers.authorization);
        return await limited("mp3",response,async()=>{
          await readBody(request,256);
          const kind=orderAction[2];
          if(kind==="checkout" && typeof orders.checkout!=="function") throw new RequestError(503,"支付测试收银台尚未配置。");
          if(kind==="simulate-payment" && (fsTest.enabled||guestRequested)) throw new RequestError(403,"仅接受支付平台服务端核对结果。");
          if(kind==="verify-payment" && typeof orders.verify!=="function") throw new RequestError(503,"支付核对尚未开放。");
          const action=kind==="retry"?orders.retry:kind==="checkout"?orders.checkout:kind==="verify-payment"?orders.verify:orders.confirm;
          json(response,202,await action(orderAction[1],request.headers["x-order-token"]));
        });
      }
      if (request.url === "/api/mp3/jobs") return await limited("mp3", response, async () => {
        const body = await readBody(request, 400 * 1024);
        json(response, 202, await mp3.start(body, request.headers.authorization));
      });
      if (request.url === "/api/speech") return await limited("speech", response, () => createSpeech(request, response));
      if (request.url === "/api/fetch-url") return await limited("page", response, () => fetchWebPage(request, response));
      if (request.url === "/api/analytics") return await limited("analytics", response, () => recordAnalytics(request, response));
    }
    if (request.method === "GET" || (request.method === "HEAD" && (request.url === "/" || staticFiles.has(request.url.split("?")[0])))) return await serveStatic(request, response);
    response.writeHead(405); response.end("Method Not Allowed");
  } catch (error) {
    if (!(error instanceof RequestError)) console.error("Request failed", error.name);
    if (!response.headersSent) json(response, error.status || 500, { error: error.status ? error.message : "服务器暂时不可用，请稍后再试。" });
    else if (!response.writableEnded) response.end();
  }
});

function getLanAddresses() {
  try { return Object.values(os.networkInterfaces())
    .flat()
    .filter((item) => item && item.family === "IPv4" && !item.internal)
    .map((item) => item.address); } catch { return []; }
}

if(liveService){
  let stopping=false;const stop=()=>{if(stopping)return;stopping=true;server.close();void liveService.close().finally(()=>process.exit(0));};
  process.once('SIGTERM',stop);process.once('SIGINT',stop);
}
server.listen(port, host, () => {
  console.log(`长文朗读器已启动：http://127.0.0.1:${port}`);
  for (const address of getLanAddresses()) console.log(`手机访问：http://${address}:${port}`);
  console.log(`Edge TTS：${edgePython}`);
});
