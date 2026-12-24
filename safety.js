import http from "node:http";
import https from "node:https";
import dns from "node:dns/promises";
import net from "node:net";

export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
export function publicIPv4(ip) {
  if (net.isIP(ip) !== 4) return false;
  const [a,b,c] = ip.split(".").map(Number);
  return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113));
}
export function validateURL(value) {
  let url;
  try { url = new URL(value); } catch { throw new RequestError(400, "请输入有效的网页链接。"); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.port || url.hostname.endsWith(".local") || url.hostname === "localhost" ||
      url.hostname.startsWith("[") || (net.isIP(url.hostname) && !publicIPv4(url.hostname))) {
    throw new RequestError(400, "只能读取公开的 HTTP/HTTPS 网页（标准端口）。");
  }
  return url;
}
async function resolvePublic(hostname, signal) {
  if (net.isIP(hostname)) {
    if (!publicIPv4(hostname)) throw new RequestError(400, "不允许访问非公网地址。");
    return hostname;
  }
  let addresses;
  let abort;
  try {
    addresses = await Promise.race([
      dns.lookup(hostname, { family: 4, all: true }),
      new Promise((_, reject) => {
        abort = () => reject(new RequestError(504, "网页读取超时。"));
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
      })
    ]);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(400, "无法解析网页地址。");
  } finally { if (abort) signal.removeEventListener("abort", abort); }
  if (!addresses.length || addresses.some(({address}) => !publicIPv4(address))) {
    throw new RequestError(400, "不允许访问非公网地址。");
  }
  return addresses[0].address;
}
export async function fetchPublicPage(value) {
  let url = validateURL(value);
  const signal = AbortSignal.timeout(15000);
  for (let i = 0; i < 6; i++) {
    const address = await resolvePublic(url.hostname, signal);
    const result = await new Promise((resolve, reject) => {
      const client = url.protocol === "https:" ? https : http;
      const req = client.get(url, {
        // Connect only to the previously validated IP, keeping original host and TLS verification.
        lookup: (_name, options, callback) => options.all
          ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4),
        family: 4, agent: false, signal,
        headers: { "User-Agent": "LongReadAloud/0.2 (reader app)", "Accept-Encoding": "identity" }
      }, res => {
        res.on("error", reject);
        const status = res.statusCode;
        if ([301,302,303,307,308].includes(status) && res.headers.location) {
          res.destroy(); resolve({ redirect: res.headers.location }); return;
        }
        if (status < 200 || status >= 300) {
          res.destroy(); reject(new RequestError(502, "原网页暂时无法读取。")); return;
        }
        const contentType = res.headers["content-type"] || "";
        if (!/^text\/(html|plain)(?:;|$)/i.test(contentType)) {
          res.destroy(); reject(new RequestError(400, "这个链接不是可读取的网页文本。")); return;
        }
        if (res.headers["content-encoding"] && res.headers["content-encoding"] !== "identity") {
          res.destroy(); reject(new RequestError(502, "原网页使用了不支持的压缩方式。")); return;
        }
        const limit = 8 * 1024 * 1024;
        if (Number(res.headers["content-length"]) > limit) {
          res.destroy(); reject(new RequestError(413, "网页太大（上限 8 MB）。")); return;
        }
        const chunks = []; let size = 0;
        res.on("data", chunk => {
          size += chunk.length;
          if (size > limit) { reject(new RequestError(413, "网页太大（上限 8 MB）。")); res.destroy(); }
          else chunks.push(chunk);
        });
        res.on("end", () => resolve({ data: Buffer.concat(chunks), contentType, url: url.href }));
      });
      req.on("error", reject);
    }).catch(error => {
      if (error instanceof RequestError) throw error;
      throw new RequestError(signal.aborted ? 504 : 502, signal.aborted ? "网页读取超时。" : "原网页连接失败。");
    });
    if (!result.redirect) return result;
    url = validateURL(new URL(result.redirect, url).href);
  }
  throw new RequestError(400, "网页重定向次数过多。");
}
