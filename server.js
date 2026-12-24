import http from "node:http";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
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

function isPrivateOrLocalHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (["localhost", "localhost.localdomain", "::1"].includes(host) || host.endsWith(".local")) return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  const private172 = host.match(/^172\.(\d+)\./);
  return Boolean(private172 && Number(private172[1]) >= 16 && Number(private172[1]) <= 31);
}

function decodeHtmlEntities(text) {
  const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return text
    .replace(/&#(x[0-9a-f]+|\d+);?/gi, (_, code) => {
      const value = code.toLowerCase().startsWith("x") ? parseInt(code.slice(1), 16) : parseInt(code, 10);
      return Number.isFinite(value) ? String.fromCodePoint(value) : "";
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
  const headerCharset = contentType.match(/charset\s*=\s*([^;\s]+)/i)?.[1];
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
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function createSpeech(request, response) {
  const body = JSON.parse(await readBody(request));
  const input = String(body.input || "").trim();
  if (!input) {
    response.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "缺少要朗读的文字。" }));
    return;
  }

  const speed = Math.min(2, Math.max(0.5, Number(body.speed) || 1));
  const rate = Math.round((speed - 1) * 100);
  const child = spawn(edgePython, [path.join(root, "edge_tts_generate.py")]);
  const output = [];
  const errors = [];
  child.stdout.on("data", (chunk) => output.push(chunk));
  child.stderr.on("data", (chunk) => errors.push(chunk));
  child.on("error", (error) => {
    response.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: `Edge TTS 启动失败：${error.message}` }));
  });
  child.on("close", (code) => {
    if (response.writableEnded) return;
    if (code !== 0) {
      response.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ error: `Edge TTS 生成失败：${Buffer.concat(errors).toString("utf8").trim() || "未知错误"}` }));
      return;
    }
    response.writeHead(200, { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" });
    response.end(Buffer.concat(output));
  });
  child.stdin.end(JSON.stringify({ input: input.slice(0, 4096), voice: body.voice, rate }));
}

async function fetchWebPage(request, response) {
  const body = JSON.parse(await readBody(request));
  let pageUrl;
  try {
    pageUrl = new URL(String(body.url || "").trim());
  } catch {
    response.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "请输入有效的网页链接，例如 https://example.com/article" }));
    return;
  }
  if (!["http:", "https:"].includes(pageUrl.protocol) || isPrivateOrLocalHost(pageUrl.hostname)) {
    response.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "为了安全，只能读取公开的 http/https 网页。" }));
    return;
  }

  const upstream = await fetch(pageUrl, {
    headers: { "User-Agent": "LongReadAloud/0.2 (reader app)" },
    redirect: "follow",
    signal: AbortSignal.timeout(15000)
  });
  if (!upstream.ok) throw new Error(`网页返回 ${upstream.status}`);
  if (upstream.url) {
    const finalUrl = new URL(upstream.url);
    if (isPrivateOrLocalHost(finalUrl.hostname)) throw new Error("网页重定向到了本地地址，已阻止读取。");
  }
  const contentType = upstream.headers.get("content-type") || "";
  if (!contentType.includes("text/html") && !contentType.includes("text/plain")) {
    throw new Error("这个链接不是可读取的网页文本。");
  }
  const data = Buffer.from(await upstream.arrayBuffer());
  if (data.length > 8 * 1024 * 1024) throw new Error("网页太大，暂时无法读取（上限 8 MB）。");
  const result = extractReadableText(decodeWebPage(data, contentType));
  if (result.text.length < 30) throw new Error("没有提取到足够的正文，可能是登录页或动态网页。");
  response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify({ ...result, url: upstream.url || pageUrl.href }));
}

async function serveStatic(request, response) {
  const requested = request.url === "/" ? "/index.html" : request.url.split("?")[0];
  const filePath = path.normalize(path.join(publicDir, requested));
  if (!filePath.startsWith(publicDir)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }

  try {
    const data = await fs.readFile(filePath);
    response.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)] || "application/octet-stream",
      "Cache-Control": "no-cache"
    });
    response.end(data);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
}

const server = http.createServer(async (request, response) => {
  try {
    if (request.method === "POST" && request.url === "/api/speech") {
      await createSpeech(request, response);
      return;
    }
    if (request.method === "POST" && request.url === "/api/fetch-url") {
      await fetchWebPage(request, response);
      return;
    }
    if (request.method === "GET") {
      await serveStatic(request, response);
      return;
    }
    response.writeHead(405);
    response.end("Method Not Allowed");
  } catch (error) {
    console.error(error);
    response.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({ error: "服务器出现错误，请查看终端日志。" }));
  }
});

function getLanAddresses() {
  return Object.values(os.networkInterfaces())
    .flat()
    .filter((item) => item && item.family === "IPv4" && !item.internal)
    .map((item) => item.address);
}

server.listen(port, host, () => {
  console.log(`长文朗读器已启动：http://127.0.0.1:${port}`);
  for (const address of getLanAddresses()) console.log(`手机访问：http://${address}:${port}`);
  console.log(`Edge TTS：${edgePython}`);
});
